/**
 * Resumable Relay SSE Stream Reader.
 *
 * All bytes on HTTP 200 `/api/relay/start` and `/api/relay/stream` map 1:1 to `job.chunks`
 * (queued turns return `202 Accepted` JSON `{ id, state: 'queued', bytes: 0 }` and poll
 * `/api/relay/status` before opening `/stream`).
 */
import { splitReasoning } from '../../shared/lib/text.js';
import { anySignal, parseSseFrames } from './api.js';
import { isAppLocked } from './gate-ui.js';

export { splitReasoning };

const defaultQueuedDelayMs = (n) => Math.min(500, 150 + n * 100);

function isForegroundReady() {
    return !globalThis.document?.hidden && !isAppLocked();
}

/**
 * Passively waits until the tab is visible and unlocked (past #gateCover / Face ID)
 * without making network calls or consuming reconnect attempts.
 */
export function waitForForeground(sig) {
    if (sig?.aborted || isForegroundReady()) return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        let lockPoll = null;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearInterval(lockPoll);
            globalThis.document?.removeEventListener?.('visibilitychange', check);
            globalThis.window?.removeEventListener?.('focus', check);
            globalThis.window?.removeEventListener?.('pageshow', check);
            globalThis.window?.removeEventListener?.('online', check);
            globalThis.window?.removeEventListener?.('depart-foreground-ready', check);
            sig?.removeEventListener?.('abort', finish);
            resolve();
        };
        const check = () => {
            if (sig?.aborted || isForegroundReady()) finish();
        };
        globalThis.document?.addEventListener?.('visibilitychange', check);
        globalThis.window?.addEventListener?.('focus', check);
        globalThis.window?.addEventListener?.('pageshow', check);
        globalThis.window?.addEventListener?.('online', check);
        globalThis.window?.addEventListener?.('depart-foreground-ready', check);
        sig?.addEventListener?.('abort', finish, { once: true });
        lockPoll = setInterval(check, 250);
        lockPoll?.unref?.();
        check();
    });
}

export function parseSseChunk(carry, chunkText) {
    const joined = `${carry || ''}${chunkText || ''}`;
    const { events, carry: nextCarry } = parseSseFrames(carry, chunkText, { mode: 'line' });
    let delta = '';
    let hasReasoning = /(?:^|\r?\n):[ \t]*thinking(?:\r?\n)/i.test(joined);
    let done = false;
    let error = null;
    let errorCode = '';

    for (const frame of events) {
        const payload = frame.data;
        if (payload === '[DONE]') { done = true; continue; }
        try {
            const obj = JSON.parse(payload);
            if (obj?.error) {
                error = typeof obj.error === 'string' ? obj.error : (obj.error.message || 'Generation error');
                if (typeof obj.error?.code === 'string') errorCode = obj.error.code;
                else if (typeof obj.code === 'string') errorCode = obj.code;
                continue;
            }
            const choice = obj?.choices?.[0];
            if ((typeof choice?.delta?.reasoning_content === 'string' && choice.delta.reasoning_content)
                || (typeof choice?.delta?.reasoning === 'string' && choice.delta.reasoning)) {
                hasReasoning = true;
            }
            const piece = choice?.text ?? choice?.delta?.content ?? obj?.content ?? '';
            if (typeof piece === 'string') delta += piece;
        } catch { /* ignore partial/heartbeat line */ }
    }
    return { delta, hasReasoning, done, error, errorCode, carry: nextCarry };
}

function waitForReconnectDelay(ms, sig) {
    if (sig?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const onWake = () => {
            clearTimeout(timer);
            globalThis.document?.removeEventListener?.('visibilitychange', onVis);
            globalThis.window?.removeEventListener?.('online', onVis);
            globalThis.window?.removeEventListener?.('depart-foreground-ready', onVis);
            sig?.removeEventListener?.('abort', onWake);
            resolve();
        };
        const onVis = () => { if (isForegroundReady()) onWake(); };
        const timer = setTimeout(onWake, ms);
        globalThis.document?.addEventListener?.('visibilitychange', onVis);
        globalThis.window?.addEventListener?.('online', onVis);
        globalThis.window?.addEventListener?.('depart-foreground-ready', onVis);
        sig?.addEventListener?.('abort', onWake, { once: true });
    });
}

function createRelayReader({ api, getJobId, onToken, signal, deferAck = false }) {
    const decoder = new TextDecoder('utf-8');
    let receivedBytes = 0;
    let carry = '';
    let rawText = '';
    let done = false;
    let queued = false;

    const applyParsed = (parsed) => {
        if (parsed.delta) {
            queued = false;
            rawText += parsed.delta;
            onToken?.(splitReasoning(rawText), rawText);
        } else if (parsed.hasReasoning && !rawText.trim()) {
            queued = false;
            onToken?.({ text: '', reasoning: '', inThought: true }, rawText);
        }
        if (parsed.error) {
            throw Object.assign(new Error(parsed.error), {
                fatalSseError: true,
                ...(parsed.errorCode ? { code: parsed.errorCode } : {}),
            });
        }
        if (parsed.done) done = true;
    };

    async function consumeResponse(res) {
        if (!res.ok) {
            const raw = await res.text?.().catch(() => '') || '';
            let msg = raw;
            let code = '';
            let data = null;
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    data = parsed;
                    if (typeof parsed.error === 'string' && parsed.error) msg = parsed.error;
                    else if (typeof parsed.error?.message === 'string' && parsed.error.message) msg = parsed.error.message;
                    if (typeof parsed.code === 'string') code = parsed.code;
                    else if (typeof parsed.error?.code === 'string') code = parsed.error.code;
                }
            } catch { /* plain text error */ }
            const nonRetryable = [400, 402, 403, 404, 409, 410, 422, 429].includes(res.status)
                || code.startsWith('remote_')
                || code === 'remote-tries-blocked'
                || code === 'prompt_expired';
            throw Object.assign(new Error(msg || `Model request failed (${res.status})`), {
                status: res.status,
                ...(code ? { code } : {}),
                ...(data ? { data } : {}),
                ...(nonRetryable ? { fatalSseError: true } : {}),
            });
        }
        if (!res.body) return;
        const reader = res.body.getReader();
        while (true) {
            const { value, done: streamEnd } = await reader.read();
            if (streamEnd) break;
            if (!value?.byteLength) continue;
            receivedBytes += value.byteLength;
            queued = false;
            const parsed = parseSseChunk(carry, decoder.decode(value, { stream: true }));
            carry = parsed.carry;
            applyParsed(parsed);
        }
    }

    async function retireErroredJob(knownBytes = 0) {
        const jid = getJobId();
        await Promise.resolve(api.abortTurn?.(jid)).catch(() => {});
        const ackBytes = Math.max(receivedBytes, Number(knownBytes) || 0);
        if (ackBytes > 0) await Promise.resolve(api.ackTurn?.(jid, ackBytes)).catch(() => {});
    }

    function checkStatus(st, initialErr, throwOnMissingWhenEmpty) {
        if (st.state === 'aborted') {
            if (receivedBytes > 0 || !throwOnMissingWhenEmpty) return 'stop';
            throw Object.assign(new Error('Generation stopped'), { relayAborted: true });
        }
        if (st.state === 'missing') {
            if (receivedBytes > 0 || !throwOnMissingWhenEmpty) return 'stop';
            throw Object.assign(initialErr || new Error('Generation interrupted'), { relayMissing: true });
        }
        if (st.state === 'error') {
            throw Object.assign(new Error(st.error || 'Generation error'), {
                fatalSseError: true,
                relayBytes: Number(st.bytes) || 0,
                ...(st.code ? { code: st.code } : {}),
                ...(st.status ? { status: st.status } : {}),
            });
        }
        if (st.state === 'done' && st.delivered && receivedBytes < (st.bytes || 0)) {
            throw Object.assign(new Error('Turn was already delivered on another device.'), { alreadyDelivered: true });
        }
        if (st.state === 'queued') { queued = true; return 'queued'; }
        queued = false;
        return 'continue';
    }

    async function finalize() {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const tail = carry + decoder.decode();
        carry = '';
        if (tail.trim()) {
            try { applyParsed(parseSseChunk(tail, '\n')); }
            catch (err) { if (err?.fatalSseError) await retireErroredJob(); throw err; }
        }
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (!deferAck && receivedBytes > 0) await api.ackTurn(getJobId(), receivedBytes);
        const finalSplit = splitReasoning(rawText);
        return { text: finalSplit.text.trim(), reasoning: finalSplit.reasoning, bytes: receivedBytes };
    }

    return {
        get receivedBytes() { return receivedBytes; },
        get queued() { return queued; },
        set queued(v) { queued = Boolean(v); },
        get done() { return done; },
        set done(v) { done = Boolean(v); },
        consumeResponse, retireErroredJob, checkStatus, finalize,
    };
}

async function resumeRelayLoop({
    api, reader, getJobId, signal, onQueued, onReconnecting,
    maxAttempts, delayMs, queuedDelayMs = defaultQueuedDelayMs, throwOnMissingWhenEmpty,
    initialErr = null, startImmediate = false, alreadyNotifiedQueued = false,
}) {
    let attempt = 0;
    let queuedPolls = 0;
    let immediate = startImmediate;
    let notifiedQueued = alreadyNotifiedQueued;
    let stoppedCleanly = false;

    while (!reader.done && !signal?.aborted) {
        let wokeFromBackground = false;
        if (!isForegroundReady()) {
            await waitForForeground(signal);
            if (signal?.aborted) throw initialErr || new DOMException('Aborted', 'AbortError');
            wokeFromBackground = true;
        }
        if (!immediate) {
            if (++attempt > maxAttempts) break;
            onReconnecting?.(attempt);
            if (!wokeFromBackground) {
                await waitForReconnectDelay(delayMs(attempt), signal);
                if (signal?.aborted) throw initialErr || new DOMException('Aborted', 'AbortError');
                if (!isForegroundReady()) {
                    attempt--;
                    continue;
                }
            }
        }
        immediate = false;

        let st;
        try { st = await api.statusTurn(getJobId(), signal); }
        catch (err) {
            if (err?.code === 'account-changed' || signal?.aborted) throw err;
            if (!isForegroundReady()) {
                if (attempt > 0) attempt--;
                continue;
            }
            if (attempt >= maxAttempts) throw err;
            continue;
        }

        let action;
        try { action = reader.checkStatus(st, initialErr, throwOnMissingWhenEmpty); }
        catch (err) { if (err?.fatalSseError) await reader.retireErroredJob(err.relayBytes); throw err; }
        if (action === 'stop') { stoppedCleanly = true; break; }
        if (action === 'queued') {
            if (!notifiedQueued) { notifiedQueued = true; onQueued?.(); }
            if (!isForegroundReady()) {
                immediate = true;
                continue;
            }
            if (++queuedPolls > 1300) throw new Error('Turn waited in queue too long');
            await waitForReconnectDelay(queuedDelayMs(queuedPolls), signal);
            if (signal?.aborted) throw initialErr || new DOMException('Aborted', 'AbortError');
            immediate = true;
            continue;
        }

        try {
            if (st.bytes > reader.receivedBytes || st.state === 'running') {
                await reader.consumeResponse(await api.streamTurn(getJobId(), reader.receivedBytes, signal));
            }
            if (st.state === 'done' && reader.receivedBytes >= (st.bytes || 0)) reader.done = true;
        } catch (err) {
            if (err?.fatalSseError) { await reader.retireErroredJob(err.relayBytes); throw err; }
            if (err?.code === 'account-changed' || err?.alreadyDelivered || signal?.aborted) throw err;
            if (!isForegroundReady()) {
                if (attempt > 0) attempt--;
                continue;
            }
            if (attempt >= maxAttempts) throw err;
        }
    }
    if (signal?.aborted) throw initialErr || new DOMException('Aborted', 'AbortError');
    if (!reader.done && !stoppedCleanly) {
        throw new Error('Connection lost before reply finished');
    }
}

export async function streamRelayTurn({
    api, id, avatar, chat, type = 'normal', len = 0, device = '', read = 'off', prediction = '',
    params, signal, onToken, onQueued, onReconnecting, onJobId, deferAck = false,
    delayMs = (a) => Math.min(4000, 600 * a),
    queuedDelayMs = defaultQueuedDelayMs,
}) {
    let relayJobId = id;
    let prepared = false;
    let startedQueued = false;
    const reader = createRelayReader({ api, getJobId: () => relayJobId, onToken, signal, deferAck });

    // Wake-from-sleep dead-socket detector (skipped while queued behind another user).
    const startCtrl = new AbortController();
    const startSignal = anySignal([signal, startCtrl.signal]);
    let wakeProbe = null;
    let bytesAtWake = 0;
    const onWake = () => {
        if (!isForegroundReady() || reader.done || reader.queued) return;
        clearTimeout(wakeProbe);
        bytesAtWake = reader.receivedBytes;
        wakeProbe = setTimeout(() => {
            if (!reader.done && !reader.queued && reader.receivedBytes === bytesAtWake && !signal?.aborted) {
                try { startCtrl.abort(); } catch { /* ignore */ }
            }
        }, 2500);
    };
    globalThis.document?.addEventListener?.('visibilitychange', onWake);
    globalThis.window?.addEventListener?.('depart-foreground-ready', onWake);

    let initialErr = null;
    try {
        const res = await api.startTurn({ id, avatar, chat, type, len, device, read, prediction, params }, startSignal);
        const serverJobId = res.headers?.get?.('x-relay-job');
        if (serverJobId && serverJobId !== relayJobId) { relayJobId = serverJobId; onJobId?.(relayJobId); }
        prepared = res.headers?.get?.('x-depart-prepared') === '1';
        if (res.status === 202) {
            reader.queued = true;
            startedQueued = true;
            const info = await res.json?.().catch(() => null);
            if (info?.id && info.id !== relayJobId) { relayJobId = info.id; onJobId?.(relayJobId); }
            onQueued?.();
        } else {
            await reader.consumeResponse(res);
        }
    } catch (err) {
        if (err?.fatalSseError) { await reader.retireErroredJob(); throw err; }
        if (err?.code === 'account-changed' || signal?.aborted) throw err;
        initialErr = err;
    } finally {
        clearTimeout(wakeProbe);
        globalThis.document?.removeEventListener?.('visibilitychange', onWake);
        globalThis.window?.removeEventListener?.('depart-foreground-ready', onWake);
    }

    if (!reader.done && !signal?.aborted) {
        if (startedQueued && isForegroundReady()) {
            const firstDelay = queuedDelayMs(0);
            if (firstDelay > 0) await waitForReconnectDelay(firstDelay, signal);
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        }
        await resumeRelayLoop({
            api, reader, getJobId: () => relayJobId, signal, onQueued, onReconnecting,
            maxAttempts: 8, delayMs, queuedDelayMs, throwOnMissingWhenEmpty: true,
            initialErr, startImmediate: startedQueued, alreadyNotifiedQueued: startedQueued,
        });
    }
    return { ...(await reader.finalize()), prepared, relayJobId };
}

export async function resumePendingTurn({
    api, id, onToken, onQueued, onReconnecting, signal, deferAck = false,
    delayMs = (a) => 700 * a,
    queuedDelayMs = defaultQueuedDelayMs,
}) {
    const reader = createRelayReader({ api, getJobId: () => id, onToken, signal, deferAck });
    await resumeRelayLoop({
        api, reader, getJobId: () => id, signal, onQueued, onReconnecting,
        maxAttempts: 6, delayMs, queuedDelayMs, throwOnMissingWhenEmpty: false, startImmediate: true,
    });
    return reader.finalize();
}
