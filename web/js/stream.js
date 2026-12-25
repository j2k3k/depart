/**
 * Resumable Relay SSE Stream Reader.
 *
 * All bytes on HTTP 200 `/api/relay/start` and `/api/relay/stream` map 1:1 to `job.chunks`
 * (queued turns return `202 Accepted` JSON `{ id, state: 'queued', bytes: 0 }` and poll
 * `/api/relay/status` before opening `/stream`).
 */
import { splitReasoning } from '../../shared/lib/text.js';
import { anySignal, parseSseFrames } from './api.js';

export { splitReasoning };

export function parseSseChunk(carry, chunkText) {
    const { events, carry: nextCarry } = parseSseFrames(carry, chunkText, { mode: 'line' });
    let delta = '';
    let done = false;
    let error = null;

    for (const frame of events) {
        const payload = frame.data;
        if (payload === '[DONE]') { done = true; continue; }
        try {
            const obj = JSON.parse(payload);
            if (obj?.error) {
                error = typeof obj.error === 'string' ? obj.error : (obj.error.message || 'Generation error');
                continue;
            }
            const piece = obj?.choices?.[0]?.text ?? obj?.choices?.[0]?.delta?.content ?? obj?.content ?? '';
            if (typeof piece === 'string') delta += piece;
        } catch { /* ignore partial/heartbeat line */ }
    }
    return { delta, done, error, carry: nextCarry };
}

function waitForReconnectDelay(ms, sig) {
    if (sig?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const onWake = () => {
            clearTimeout(timer);
            globalThis.document?.removeEventListener?.('visibilitychange', onVis);
            globalThis.window?.removeEventListener?.('online', onWake);
            sig?.removeEventListener?.('abort', onWake);
            resolve();
        };
        const onVis = () => { if (!globalThis.document?.hidden) onWake(); };
        const timer = setTimeout(onWake, ms);
        globalThis.document?.addEventListener?.('visibilitychange', onVis);
        globalThis.window?.addEventListener?.('online', onWake);
        sig?.addEventListener?.('abort', onWake, { once: true });
    });
}

function createRelayReader({ api, getJobId, onToken, signal }) {
    const decoder = new TextDecoder('utf-8');
    let receivedBytes = 0;
    let carry = '';
    let rawText = '';
    let done = false;
    let queued = false;

    const applyParsed = (parsed) => {
        if (parsed.error) throw Object.assign(new Error(parsed.error), { fatalSseError: true });
        if (parsed.delta) {
            queued = false;
            rawText += parsed.delta;
            onToken?.(splitReasoning(rawText), rawText);
        }
        if (parsed.done) done = true;
    };

    async function consumeResponse(res) {
        if (!res.ok) {
            const msg = await res.text?.().catch(() => '') || '';
            throw new Error(msg || `Model request failed (${res.status})`);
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
        if (st.state === 'missing' || st.state === 'aborted') {
            if (receivedBytes > 0 || !throwOnMissingWhenEmpty) return 'stop';
            throw initialErr || new Error('Generation interrupted');
        }
        if (st.state === 'error') {
            throw Object.assign(new Error(st.error || 'Generation error'), { fatalSseError: true, relayBytes: Number(st.bytes) || 0 });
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
        if (receivedBytes > 0) await api.ackTurn(getJobId(), receivedBytes);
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
    maxAttempts, delayMs, queuedDelayMs = (n) => Math.min(1500, 250 + n * 200), throwOnMissingWhenEmpty,
    initialErr = null, startImmediate = false, alreadyNotifiedQueued = false,
}) {
    let attempt = 0;
    let queuedPolls = 0;
    let immediate = startImmediate;
    let notifiedQueued = alreadyNotifiedQueued;
    let stoppedCleanly = false;

    while (!reader.done && !signal?.aborted) {
        if (!immediate) {
            if (++attempt > maxAttempts) break;
            onReconnecting?.(attempt);
            await waitForReconnectDelay(delayMs(attempt), signal);
            if (signal?.aborted) throw initialErr || new DOMException('Aborted', 'AbortError');
        }
        immediate = false;

        let st;
        try { st = await api.statusTurn(getJobId(), signal); }
        catch (err) {
            if (err?.code === 'account-changed' || signal?.aborted || attempt >= maxAttempts) throw err;
            continue;
        }

        let action;
        try { action = reader.checkStatus(st, initialErr, throwOnMissingWhenEmpty); }
        catch (err) { if (err?.fatalSseError) await reader.retireErroredJob(err.relayBytes); throw err; }
        if (action === 'stop') { stoppedCleanly = true; break; }
        if (action === 'queued') {
            if (!notifiedQueued) { notifiedQueued = true; onQueued?.(); }
            if (++queuedPolls > 600) throw new Error('Turn waited in queue too long');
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
            if (err?.code === 'account-changed' || err?.alreadyDelivered || signal?.aborted || attempt >= maxAttempts) throw err;
        }
    }
    if (signal?.aborted) throw initialErr || new DOMException('Aborted', 'AbortError');
    if (!reader.done && !stoppedCleanly) {
        throw new Error('Connection lost before reply finished');
    }
}

export async function streamRelayTurn({
    api, id, avatar, chat, type = 'normal', len = 0, device = '', read = 'off', prediction = '',
    params, signal, onToken, onQueued, onReconnecting, onJobId,
    delayMs = (a) => Math.min(4000, 600 * a),
    queuedDelayMs = (n) => Math.min(1500, 250 + n * 200),
}) {
    let relayJobId = id;
    let prepared = false;
    let startedQueued = false;
    const reader = createRelayReader({ api, getJobId: () => relayJobId, onToken, signal });

    // Wake-from-sleep dead-socket detector (skipped while queued behind another user).
    const startCtrl = new AbortController();
    const startSignal = anySignal([signal, startCtrl.signal]);
    let wakeProbe = null;
    let bytesAtWake = 0;
    const onWake = () => {
        if (globalThis.document?.hidden || reader.done || reader.queued) return;
        clearTimeout(wakeProbe);
        bytesAtWake = reader.receivedBytes;
        wakeProbe = setTimeout(() => {
            if (!reader.done && !reader.queued && reader.receivedBytes === bytesAtWake && !signal?.aborted) {
                try { startCtrl.abort(); } catch { /* ignore */ }
            }
        }, 2500);
    };
    globalThis.document?.addEventListener?.('visibilitychange', onWake);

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
    }

    if (!reader.done && !signal?.aborted) {
        await resumeRelayLoop({
            api, reader, getJobId: () => relayJobId, signal, onQueued, onReconnecting,
            maxAttempts: 8, delayMs, queuedDelayMs, throwOnMissingWhenEmpty: true,
            initialErr, startImmediate: startedQueued, alreadyNotifiedQueued: startedQueued,
        });
    }
    return { ...(await reader.finalize()), prepared, relayJobId };
}

export async function resumePendingTurn({
    api, id, onToken, onQueued, onReconnecting, signal,
    delayMs = (a) => 700 * a,
    queuedDelayMs = (n) => Math.min(1500, 250 + n * 200),
}) {
    const reader = createRelayReader({ api, getJobId: () => id, onToken, signal });
    await resumeRelayLoop({
        api, reader, getJobId: () => id, signal, onQueued, onReconnecting,
        maxAttempts: 6, delayMs, queuedDelayMs, throwOnMissingWhenEmpty: false, startImmediate: true,
    });
    return reader.finalize();
}
