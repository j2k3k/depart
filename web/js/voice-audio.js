/**
 * Pure WebAudio & progressive 24kHz PCM playback engine for Read Aloud.
 *
 * Zero DOM dependencies — locked state and UI updates flow strictly through callbacks.
 * Non-negotiable invariants:
 *  - On iOS Safari/PWA, `navigator.audioSession.type = 'playback'` is set synchronously
 *    during the user gesture BEFORE `new AudioContext()` so audio plays in Silent Mode.
 *  - Audio is decoded directly from POST responses (JSON WAV or binary-framed 24kHz PCM).
 *    No object URLs, media elements, caches, or web storage.
 */
import { isSayLine } from '../../shared/lib/text.js';
import { anySignal, sleep } from './api.js';

// Only these fixed messages can reach the phone or the local debug report.
const PROBLEMS = new Map([
    ['voice_busy', 'The host is still busy. Try the speaker again when the current job finishes.'],
    ['voice_timeout', 'Speech took too long. Tap the speaker to try again.'],
    ['voice_stopped', 'Speech was interrupted on the host. Tap the speaker to try again.'],
    ['voice_missing', 'Read Aloud isn’t set up on this computer yet.'],
    ['worker_exit', 'The speech worker stopped on the host. Tap the speaker to restart it.'],
    ['worker_audio', 'The host could not produce a playable recording for this line.'],
    ['voice_passage', 'This passage differs from the saved version. Let the story finish syncing, then try again.'],
    ['voice_expired', 'The reading session expired. Tap the speaker to start it again.'],
    ['voice_session', 'The audio request needs a fresh sign-in. Reopen Depart when your draft is safe.'],
    ['voice_network', 'The connection dropped while fetching audio. Tap the speaker to try again.'],
    ['voice_context', 'The device interrupted playback. Tap the speaker to re-enable audio.'],
    ['voice_decode', 'The device could not decode this recording. Tap the speaker to try again.'],
    ['voice_plan', 'The host could not prepare this passage. Check the story has finished saving.'],
    ['voice_speak', 'The host could not read this line. Check Debug > Events for the last audio step.'],
    ['voice_upload_invalid', 'Audio clip must be a valid WAV file under 1 MiB.'],
    ['voice_upload_duration', 'Audio clip length is outside the allowed window.'],
    ['voice_upload_silent', 'Audio clip is too quiet or silent. Record or pick a clearer clip.'],
    ['voice_forbidden', 'Cannot modify saved defaults or My Voices during a Try.'],
    ['voice_rate_limit', 'Too many voice uploads right now. Wait a moment and try again.'],
]);

export function voiceFailure(code, fallback = 'voice_speak', detail = '') {
    const reason = PROBLEMS.has(code) ? code : PROBLEMS.has(fallback) ? fallback : 'voice_speak';
    const msg = (typeof detail === 'string' && detail.trim()) ? detail.trim() : PROBLEMS.get(reason);
    return Object.assign(new Error(msg), { reason });
}

const VOICE_FRAME_PCM = 1;
const VOICE_FRAME_TAIL = 2;
const VOICE_FRAME_META = 3;
const VOICE_FRAME_ERROR = 4;
const MAX_BINARY_VOICE_BYTES = 4 * 1024 * 1024 + 65536;

function parseJsonFrame(text) {
    try { return JSON.parse(text); } catch { throw voiceFailure('voice_decode'); }
}

async function readBinaryVoiceStream(response, push) {
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buf = new Uint8Array(0), total = 0, pieces = 0, tail = null;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) throw voiceFailure('voice_network');
            total += value.byteLength;
            if (total > MAX_BINARY_VOICE_BYTES) throw voiceFailure('voice_decode');
            if (!buf.byteLength) {
                buf = value;
            } else {
                const merged = new Uint8Array(buf.byteLength + value.byteLength);
                merged.set(buf, 0);
                merged.set(value, buf.byteLength);
                buf = merged;
            }
            let offset = 0;
            while (buf.byteLength - offset >= 5) {
                const type = buf[offset];
                const len = new DataView(buf.buffer, buf.byteOffset + offset, 5).getUint32(1, false);
                if (len > MAX_BINARY_VOICE_BYTES) throw voiceFailure('voice_decode');
                if (buf.byteLength - offset < 5 + len) break;
                const payload = buf.slice(offset + 5, offset + 5 + len);
                offset += 5 + len;
                if (type === VOICE_FRAME_ERROR) {
                    if (len > 16384) throw voiceFailure('voice_decode');
                    const row = parseJsonFrame(decoder.decode(payload));
                    throw voiceFailure(row?.error || 'voice_speak');
                }
                if (type === VOICE_FRAME_PCM) {
                    if (!len || (len % 2) || tail !== null || ++pieces > 64) throw voiceFailure('voice_decode');
                    await push(payload);
                } else if (type === VOICE_FRAME_TAIL) {
                    if (!pieces || tail !== null || (len % 2)) throw voiceFailure('voice_decode');
                    tail = payload;
                } else if (type === VOICE_FRAME_META) {
                    if (!pieces || len > 16384) throw voiceFailure('voice_decode');
                    const meta = parseJsonFrame(decoder.decode(payload));
                    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw voiceFailure('voice_decode');
                    return { ...meta, tail: tail ?? new Uint8Array(0) };
                } else {
                    throw voiceFailure('voice_decode');
                }
            }
            if (offset) buf = buf.subarray(offset);
        }
    } finally { await reader.cancel().catch(() => {}); }
}

// Each PCM record is mono 24 kHz signed 16-bit (binary framed).
// Cache hits send a complete JSON response. A partial reading must never be retried.
export async function readVoiceResponse(response, push) {
    const contentType = response.headers.get('content-type') || '';
    if (push && contentType.includes('application/octet-stream')) return readBinaryVoiceStream(response, push);
    return response.json();
}

// The decoder's tail prevents clipped consonants. Only skip sustained
// near-silence at a join, leaving breath and final sounds in the recording.
// Use the actual decoded sample rate (iOS can resample to 44.1 or 48 kHz).
function speechWindow(buffer, previous, next, before, after) {
    if ((!previous && !next) || buffer?.numberOfChannels !== 1) return;
    const pcm = buffer.getChannelData(0), rate = buffer.sampleRate;
    if (!rate || pcm.length < rate * 0.25) return;
    const quiet = 0.00045;
    const limit = Math.min(pcm.length, Math.floor(rate * 0.65));
    let a = 0, b = pcm.length;
    if (previous) while (a < limit && Math.abs(pcm[a]) < quiet) a++;
    if (next) while (pcm.length - b < limit && Math.abs(pcm[b - 1]) < quiet) b--;
    if (b <= a) return;
    const margins = { cut: [0.035, 0.055], rush: [0.055, 0.095], linger: [0.145, 0.285], tag: [0.05, 0.1], reply: [0.08, 0.14] };
    const start = Math.max(0, a - Math.ceil(rate * (margins[before]?.[0] ?? 0.095)));
    const end = Math.min(pcm.length, b + Math.ceil(rate * (margins[after]?.[1] ?? 0.16)));
    if (!start && end === pcm.length) return;
    return [start / rate, (end - start) / rate];
}

// An estimate from the device's output clock and first non-quiet sample.
// Never record playback or ask for microphone access.
function speechStartDelay(player, buffer, when, offset = 0) {
    const rate = buffer?.sampleRate;
    if (!rate || !buffer?.getChannelData || !Number.isFinite(player.currentTime)) return;
    const pcm = buffer.getChannelData(0);
    const start = Math.round(offset * rate);
    let pos = start;
    while (pos < pcm.length && Math.abs(pcm[pos]) < 0.003) pos++;
    if (pos === pcm.length) return;
    const output = Math.max(0, player.outputLatency || player.baseLatency || 0);
    return Math.round(1000 * (Math.max(0, when - player.currentTime) + (pos - start) / rate + output));
}

export function createVoiceAudio({
    current,
    same,
    request,
    message,
    notify = () => {},
    isLocked = () => false,
    onModeChange,
    onReadingChange,
    onStateChange,
    onPlaybackChange,
    initialRate = 1,
    modelBusy = () => false,
    opening,
    depth,
    onTiming,
    report = () => {},
}) {
    let context, playback, source, pending, turnId, buffering, sessionMode = 'off';
    let paused = false, resumeWaiters = [], activePart = null, playbackInfo = null;
    let contextStale = false, needsBounce = false, clockChecked = false, stallTimer = null;
    let playbackRate = Number.isFinite(Number(initialRate)) ? Math.min(1.5, Math.max(0.75, Number(initialRate))) : 1;

    const clearStallTimer = () => {
        if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
        }
    };

    const assert = (condition) => { if (!condition) throw new Error('Voice unavailable'); };
    const emitPlayback = (next = null) => {
        playbackInfo = next ? { ...next, rate: playbackRate } : null;
        onPlaybackChange?.(playbackInfo ? { ...playbackInfo } : null);
    };
    const setRate = (rate) => {
        const clamped = Number.isFinite(Number(rate)) ? Math.min(1.5, Math.max(0.75, Number(rate))) : 1;
        playbackRate = Math.round(clamped * 100) / 100;
        if (source?.playbackRate) {
            try { source.playbackRate.value = playbackRate; } catch { /* ignore */ }
        }
        if (playbackInfo) emitPlayback({ ...playbackInfo });
        return playbackRate;
    };
    const releasePauseWaiters = () => {
        const list = resumeWaiters.splice(0);
        for (const fn of list) fn();
    };
    const state = (text = '') => { onStateChange?.(text); };

    function setAudioSession(type) {
        try {
            const session = globalThis.navigator?.audioSession;
            if (session && session.type !== type) {
                session.type = type;
                return true;
            }
        } catch { /* unsupported browser */ }
        return false;
    }

    function stopInternal(releaseSession = true) {
        clearStallTimer();
        pending = turnId = buffering = null;
        paused = false;
        releasePauseWaiters();
        try { activePart?.skip?.abort(); } catch { /* ignore */ }
        activePart = null;
        playback?.abort();
        playback = null;
        try { source?.stop(); } catch { /* Safari InvalidStateError if already stopped */ }
        try { source?.disconnect(); } catch { /* ignore */ }
        source = null;
        if (releaseSession) {
            // Suspend the hardware audio unit BEFORE returning audioSession to 'auto' so
            // WebKit/CoreAudio/WASAPI cleanly re-binds under 'playback' on the next read.
            if (context && context.state === 'running') {
                context.suspend?.().catch(() => {});
            }
            needsBounce = true;
            setAudioSession('auto');
        }
        emitPlayback(null);
        state();
    }

    function stop() {
        stopInternal(true);
    }

    function markStale() {
        contextStale = true;
        stopInternal(true);
    }

    function togglePause() {
        if (!playback || !context || isLocked()) return false;
        if (!paused) {
            paused = true;
            clearStallTimer();
            context.suspend?.().catch(() => {});
            if (playbackInfo) emitPlayback({ ...playbackInfo, status: 'paused', paused: true });
            return true;
        }
        paused = false;
        setAudioSession('playback');
        context.resume?.().catch(() => {});
        releasePauseWaiters();
        if (playbackInfo) emitPlayback({ ...playbackInfo, status: playbackInfo.totalParts ? 'playing' : 'loading', paused: false });
        return false;
    }

    function skipNext() {
        if (!playback || !activePart || isLocked()) return false;
        if (paused) {
            paused = false;
            setAudioSession('playback');
            context?.resume?.().catch(() => {});
            releasePauseWaiters();
        }
        try { activePart.skip.abort(); } catch { /* ignore */ }
        return true;
    }

    function unlock({ fromGesture = true } = {}) {
        // On iOS Safari/PWA, pure Web Audio defaults to 'auto' (ambient), which
        // the Ring/Silent switch mutes completely while AudioContext still runs
        // and fires onended. Set 'playback' synchronously on tap so Read Aloud
        // stays audible in Silent Mode without <audio> elements or media history.
        const sessionChanged = setAudioSession('playback');
        // Rebuild a closed, interrupted, or stale/re-bound context synchronously during
        // a user tap (AFTER setting audioSession = 'playback') so WebKit/CoreAudio/WASAPI
        // binds a fresh playback sink instead of staying muted until Pause -> Resume.
        const shouldRebuild = Boolean(
            context
            && (context.state === 'closed'
                || context.state === 'interrupted'
                || (fromGesture && (contextStale || sessionChanged || needsBounce))),
        );
        if (shouldRebuild) {
            context.close?.().catch(() => {});
            context = null;
            contextStale = false;
            needsBounce = false;
        } else if (context && (sessionChanged || contextStale)) {
            // Outside a user gesture (Auto-Read), preserve the unlocked context and
            // force a suspend -> resume bounce in ensurePlayback() before scheduling audio.
            needsBounce = true;
            contextStale = false;
        }
        const fresh = !context;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        context ??= new AudioCtx();
        if (fresh) {
            contextStale = false;
            needsBounce = false;
        }
        if (context.state !== 'running') context.resume().catch(() => {});
        if (fresh || context.state !== 'running' || sessionChanged) {
            const prime = context.createBufferSource();
            prime.buffer = context.createBuffer(1, 1, context.sampleRate);
            prime.connect(context.destination);
            prime.onended = () => prime.disconnect();
            prime.start();
        }
    }

    function primeGesture() {
        if (sessionMode === 'off' || playback || isLocked()) return;
        unlock({ fromGesture: true });
    }

    function unlockGesture() {
        if (isLocked()) return;
        unlock({ fromGesture: true });
    }

    function start({ fromGesture = true } = {}) {
        stopInternal(false);
        clockChecked = false;
        unlock({ fromGesture });
        playback = new AbortController();
        state('Loading audio…');
        return playback.signal;
    }

    async function ensurePlayback(player, signal) {
        signal.throwIfAborted();
        if (isLocked() || player !== context) throw voiceFailure('voice_context');
        while (paused) {
            await new Promise((resolve) => {
                const done = () => {
                    signal.removeEventListener('abort', done);
                    resolve();
                };
                resumeWaiters.push(done);
                signal.addEventListener('abort', done, { once: true });
            });
            signal.throwIfAborted();
            if (isLocked() || player !== context) throw voiceFailure('voice_context');
        }
        // If audioSession was toggled or the tab returned without a fresh gesture, force a
        // clean suspend -> resume transition so the hardware audio sink re-binds under 'playback'.
        if (needsBounce) {
            needsBounce = false;
            if (player.state === 'running' && typeof player.suspend === 'function') {
                const bounceRace = new AbortController();
                try {
                    await Promise.race([
                        player.suspend(),
                        sleep(400, anySignal([signal, bounceRace.signal])),
                    ]);
                } catch { /* proceed to resume */ }
                finally { bounceRace.abort(); }
            }
        }
        // A long first render can outlast iOS's active audio session.
        if (player.state !== 'running') {
            setAudioSession('playback');
            const resumeRace = new AbortController();
            try {
                await Promise.race([
                    player.resume(),
                    sleep(1400, anySignal([signal, resumeRace.signal])),
                ]);
            } catch { /* check the final state */ }
            finally {
                resumeRace.abort();
            }
        }
        signal.throwIfAborted();
        if (isLocked() || player !== context || player.state !== 'running') throw voiceFailure('voice_context');
    }

    // Detects a stalled OS audio sink (state === 'running' while currentTime never advances)
    // and automatically kicks suspend() -> resume() once so playback begins without Pause/Play.
    function watchStalledClock(player, signal, tBefore) {
        if (clockChecked || typeof player?.currentTime !== 'number' || typeof player?.suspend !== 'function') {
            return () => {};
        }
        clockChecked = true;
        clearStallTimer();
        let active = true;
        const cancel = () => {
            active = false;
            clearStallTimer();
        };
        stallTimer = setTimeout(() => {
            stallTimer = null;
            if (!active || paused || signal.aborted || player !== context || player.state !== 'running') return;
            if (player.currentTime > tBefore) return;
            void (async () => {
                try { await player.suspend(); } catch { /* ignore */ }
                if (!active || paused || signal.aborted || player !== context) return;
                setAudioSession('playback');
                try { await player.resume(); } catch { /* ignore */ }
            })();
        }, 250);
        stallTimer?.unref?.();
        return cancel;
    }

    async function play(wav, signal, onStart, previous = false, next = false, item) {
        signal.throwIfAborted();
        const player = context;
        let buffer;
        try {
            const raw = Uint8Array.from(atob(wav), c => c.charCodeAt(0));
            buffer = await player.decodeAudioData(raw.buffer);
        } catch { throw voiceFailure('voice_decode'); }
        await ensurePlayback(player, signal);
        signal.throwIfAborted();
        const node = source = player.createBufferSource();
        node.buffer = buffer;
        if (node.playbackRate) node.playbackRate.value = playbackRate;
        node.connect(player.destination);
        let onAbort, cancelWatch = () => {};
        try {
            await new Promise(resolve => {
                node.onended = resolve;
                onAbort = () => {
                    try { node.stop(); } catch { /* Safari InvalidStateError if already stopped */ }
                    resolve();
                };
                signal.addEventListener('abort', onAbort, { once: true });
                const tBefore = player.currentTime;
                const segment = speechWindow(buffer, previous, next, item?.before, item?.after);
                if (segment) node.start(0, ...segment);
                else node.start();
                cancelWatch = watchStalledClock(player, signal, tBefore);
                state('Stop audio');
                onStart?.(player, buffer, tBefore, segment?.[0] || 0);
            });
        } finally {
            cancelWatch();
            signal.removeEventListener('abort', onAbort);
            node.onended = null;
            node.disconnect();
            if (source === node) source = null;
        }
    }

    // Schedule successive packets on the audio clock. Waiting for an
    // onended event between packets would create gaps on a busy phone.
    async function schedulePCM(encoded, stream, signal, last = false, next = false, after) {
        const player = context;
        await ensurePlayback(player, signal);
        signal.throwIfAborted();
        if (!(encoded instanceof Uint8Array) || !encoded.byteLength || encoded.byteLength % 2) {
            throw voiceFailure('voice_decode');
        }
        const buffer = player.createBuffer(1, encoded.byteLength / 2, 24000);
        const samples = buffer.getChannelData(0);
        const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
        for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
        const segment = last && next && speechWindow(buffer, false, true, undefined, after);
        const rawDuration = segment ? segment[1] : buffer.duration;
        const rate = playbackRate || 1;
        const duration = rawDuration / rate;
        const node = player.createBufferSource();
        node.buffer = buffer;
        if (node.playbackRate) node.playbackRate.value = rate;
        node.connect(player.destination);
        const lead = stream.end ? 0.008 : 0.025;
        const tBefore = player.currentTime;
        const when = Math.max(tBefore + lead, stream.end);
        let resolve, cancelWatch = () => {};
        const ended = new Promise(done => { resolve = done; });
        const clean = () => {
            cancelWatch();
            signal.removeEventListener('abort', abort);
            node.onended = null;
            node.disconnect();
            resolve();
        };
        const abort = () => { try { node.stop(); } catch { /* Safari InvalidStateError */ } finally { clean(); } };
        node.onended = clean;
        signal.addEventListener('abort', abort, { once: true });
        try { node.start(when, 0, rawDuration); } catch (err) { clean(); throw err; }
        if (!stream.end) {
            cancelWatch = watchStalledClock(player, signal, tBefore);
            state('Stop audio');
        }
        stream.started(player, buffer, when);
        stream.end = when + duration;
        stream.lastEnded = ended;
        if (last) await ended;
    }

    async function call(owner, fields, signal, push) {
        assert(same(owner) && !isLocked());
        const value = await request(owner, fields, signal, push);
        signal?.throwIfAborted();
        assert(same(owner) && !isLocked());
        return value;
    }

    async function read(index, manual = true, turn) {
        if (manual && playback) {
            const sameIndex = playbackInfo?.index === index;
            stop();
            if (sameIndex) return;
        }
        const owner = current();
        const expected = message(index)?.mes;
        if (!owner || !expected || isLocked()) return;
        const mode = isSayLine(message(index)) ? 'dialogue' : sessionMode === 'off' ? 'full' : sessionMode;
        let signal, stage = 'voice_context';
        try {
            signal = start({ fromGesture: manual });
            emitPlayback({ status: 'loading', index, partIndex: 0, totalParts: 0, label: 'Preparing audio…', kind: 'loading', speakerId: '', paused: false });
            // One uninterrupted hold across loading, streamed packets and
            // pauses between clips. Previews and silent warm-ups skip read().
            signal.addEventListener('abort', () => onReadingChange?.(false), { once: true });
            onReadingChange?.(true);
            buffering = signal;
            report('voice_start');
            const requested = performance.now();
            let scheduled;
            const queue = [];
            const emitPart = (part, partIndex, status) => emitPlayback({
                status: paused ? 'paused' : status,
                index,
                partIndex,
                totalParts: queue.length,
                label: part.meta?.label || 'Narrator',
                kind: part.meta?.kind || 'narrator',
                speakerId: part.meta?.speakerId || '',
                cardUid: part.meta?.cardUid,
                paused,
            });
            const stream = {
                end: 0,
                started(player, buffer, when, offset) {
                    const now = performance.now();
                    if (scheduled == null) {
                        scheduled = Math.round(now - requested);
                        report('voice_playing');
                        if (activePart && !signal.aborted) {
                            emitPart(activePart, Math.max(0, queue.indexOf(activePart)), 'playing');
                        }
                    }
                    if (!onTiming || stream.measured) return;
                    try {
                        const delay = speechStartDelay(player, buffer, when, offset);
                        stream.measured = Number.isFinite(delay);
                        onTiming({ manual, scheduled, audible: stream.measured ? now + delay : undefined, requested });
                    } catch { /* diagnostics never interrupt a reading */ }
                },
            };
            const fetchPart = async (fields, id, text, push, partSignal = signal) => {
                const planning = fields.action === 'plan';
                for (let attempt = 0; ; attempt++) {
                    partSignal.throwIfAborted();
                    if (!same(owner) || isLocked() || message(id)?.mes !== text || message(index)?.mes !== expected) {
                        throw voiceFailure('voice_passage');
                    }
                    try { return await call(owner, fields, partSignal, push); }
                    catch (err) {
                        partSignal.throwIfAborted();
                        const reason = err?.reason || (err instanceof TypeError ? 'voice_network' : '');
                        if (!attempt && !(push && stream.end) && (reason === 'voice_network' || reason === 'voice_busy' || (planning && reason === 'voice_passage'))) {
                            report(reason === 'voice_busy' ? 'voice_busy_retry' : reason === 'voice_network' ? 'voice_retry' : 'voice_wait');
                            await sleep(450, partSignal, { rejectOnAbort: true });
                            continue;
                        }
                        throw voiceFailure(reason, planning ? 'voice_plan' : 'voice_speak');
                    }
                }
            };
            stage = 'voice_plan';
            const ahead = !manual && turn ? { turn } : {};
            const getPlan = () => fetchPart({ action: 'plan', index, expected, mode, ...ahead }, index, expected);
            const startedBusy = modelBusy();
            let plan = await getPlan();
            if (plan.casting === 'unresolved' && (startedBusy || modelBusy())) {
                report('voice_recast');
                const deadline = requested + 45000;
                while (modelBusy()) {
                    signal.throwIfAborted();
                    if (isLocked() || !same(owner) || message(index)?.mes !== expected) throw voiceFailure('voice_passage');
                    if (performance.now() >= deadline) throw voiceFailure('voice_busy');
                    await sleep(150, signal, { rejectOnAbort: true });
                }
                plan = await getPlan();
            }
            if (plan.casting === 'unresolved') report('voice_unresolved');
            else if (plan.casting === 'assigned') {
                report(plan.evidence === 'explicit' ? 'voice_explicit'
                    : plan.evidence === 'context' ? 'voice_contextual'
                    : plan.evidence === 'inferred' ? 'voice_inferred' : 'voice_assigned');
            }
            else if (plan.casting === 'narrator') report('voice_narrator');
            else if (plan.casting === 'prose') report('voice_prose');
            if (!plan.count && manual) notify('No dialogue to read in this passage.');
            const enqueue = ({ token, count, joins = [], parts = [] }, id, text) => {
                for (let part = 0; part < count; part++) {
                    queue.push({
                        token,
                        part,
                        id,
                        text,
                        before: joins[part - 1],
                        after: joins[part],
                        meta: parts[part] || { kind: 'narrator', label: 'Narrator' },
                        skip: new AbortController(),
                    });
                }
            };
            const previous = message(index - 1);
            if (!manual && plan.hasPlayer && mode !== 'narrator' && isSayLine(previous)) {
                const text = previous.mes;
                const say = await fetchPart({ action: 'plan', index: index - 1, expected: text, mode: 'dialogue', ...ahead }, index - 1, text);
                enqueue(say, index - 1, text);
            }
            enqueue(plan, index, expected);
            const get = (item) => {
                const { token, part, id, text, skip } = item;
                buffering = signal;
                const itemSignal = anySignal([signal, skip.signal]);
                const push = token === queue[0].token && !part && typeof context?.currentTime === 'number' ? pcm => {
                    if (!same(owner) || isLocked() || message(id)?.mes !== text || message(index)?.mes !== expected) throw voiceFailure('voice_passage');
                    return schedulePCM(pcm, stream, itemSignal);
                } : undefined;
                return fetchPart({ action: 'speak', token, part, ...(push && { progressive: 'binary' }) }, id, text, push, itemSignal)
                    .then(value => ({ value }), error => ({ error }))
                    .finally(() => { if (buffering === signal) buffering = null; });
            };
            if (queue.length) {
                activePart = queue[0];
                emitPart(queue[0], 0, 'loading');
                queue[0].pending = get(queue[0]);
            }
            let heard = false;
            const aheadCount = depth?.() === 2 ? 2 : 3;
            for (const [i, item] of queue.entries()) {
                activePart = item;
                emitPart(item, i, (heard || scheduled != null) ? 'playing' : 'loading');
                stage = 'voice_speak';
                const waiting = heard && setTimeout(() => {
                    if (!signal.aborted && same(owner) && !isLocked()) state('Loading audio…');
                }, 500);
                const { value: part, error } = await item.pending;
                item.pending = null;
                if (waiting) clearTimeout(waiting);
                signal.throwIfAborted();
                const next = queue[i + 1];
                if (next) next.pending ??= get(next);
                if (!manual) {
                    for (let k = i + 2; k <= i + aheadCount && k < queue.length; k++) {
                        queue[k].pending ??= queue[k - 1].pending.then(result =>
                            (!queue[k - 1].skip.signal.aborted && result.error) || signal.aborted
                                ? { error: result.error || signal.reason }
                                : get(queue[k]));
                    }
                }
                if (item.skip.signal.aborted) continue;
                if (error) throw error;
                if (!part || message(item.id)?.mes !== item.text || message(index)?.mes !== expected || !same(owner)) {
                    throw voiceFailure('voice_passage');
                }
                if (!part.skipped) {
                    stage = 'voice_context';
                    emitPart(item, i, 'playing');
                    if (part.prepared && !heard) {
                        report(part.readyAtTap ? 'voice_ready' : 'voice_prepared');
                        if (turn) opening?.(turn, !!part.readyAtTap);
                    }
                    if (part.cached && !heard) report('voice_replay');
                    if (part.missingVoice === true) report('voice_reference');
                    const itemSignal = anySignal([signal, item.skip.signal]);
                    try {
                        const hasTail = part.tail instanceof Uint8Array && part.tail.byteLength > 0;
                        if (hasTail && stream.end) await schedulePCM(part.tail, stream, itemSignal, true, !!next, item.after);
                        else if (stream.end && part.tail !== undefined) await stream.lastEnded;
                        else await play(part.wav, itemSignal, heard ? undefined : stream.started, heard, !!next, item);
                    } catch (err) {
                        if (!signal.aborted && item.skip.signal.aborted) {
                            heard = true;
                            continue;
                        }
                        throw err;
                    }
                    signal.throwIfAborted();
                    heard = true;
                }
            }
            if (heard) report('voice_end');
        } catch (error) {
            if (!signal?.aborted && same(owner) && !isLocked()) {
                const problem = voiceFailure(error?.reason, stage);
                report(problem.reason);
                notify(problem.message, problem.reason);
            }
        } finally { if (signal === playback?.signal) stop(); }
    }

    function received(index, type, stopped) {
        const m = message(index);
        if (stopped || !m?.mes?.trim() || m.is_user || m.is_system || !current()
            || ['first_message', 'impersonate', 'quiet', 'swipe', 'regenerate'].includes(type)) return;
        m.extra ??= {};
        m.extra.depart_voice_turn = crypto.randomUUID();
        if (sessionMode !== 'off' && !isLocked()) pending = { index, tag: m.extra.depart_voice_turn, turn: turnId };
        turnId = null;
    }

    function saved(owner, tag) {
        if (!tag || !same(owner) || tag !== pending?.tag || sessionMode === 'off') return;
        const { index, turn } = pending;
        pending = null;
        if (!isLocked() && message(index)?.extra?.depart_voice_turn === tag) read(index, false, turn);
    }

    let lastWarm = -Infinity;
    function warmOnReturn(force = false) {
        if (sessionMode === 'off' || playback || isLocked()) return;
        const owner = current();
        const now = performance.now();
        if (!owner || (!force && now - lastWarm < 45000)) return;
        lastWarm = now;
        void call(owner, { action: 'warm' }).catch(() => {});
    }

    async function audition(fields, { standalone = false } = {}) {
        const owner = standalone ? (current() || null) : current();
        assert((standalone || owner) && !isLocked());
        const signal = start();
        try {
            const data = standalone ? await request(owner, fields, signal) : await call(owner, fields, signal);
            signal?.throwIfAborted();
            assert(!isLocked() && data?.wav);
            await play(data.wav, signal);
        } finally {
            if (playback?.signal === signal) stop();
        }
    }

    async function playAudioBuffer(audioBuffer, { startSec = 0, durationSec = undefined } = {}) {
        assert(audioBuffer && !isLocked());
        const signal = start({ fromGesture: true });
        try {
            const player = context;
            await ensurePlayback(player, signal);
            signal.throwIfAborted();
            state('Playing preview…');
            await new Promise((resolve, reject) => {
                const node = player.createBufferSource();
                node.buffer = audioBuffer;
                node.connect(player.destination);
                source = node;
                const finish = () => {
                    signal.removeEventListener('abort', onAbort);
                    if (source === node) source = null;
                    try { node.disconnect(); } catch { /* ignore */ }
                    resolve();
                };
                const onAbort = () => {
                    try { node.stop(); } catch { /* ignore */ }
                    try { node.disconnect(); } catch { /* ignore */ }
                    if (source === node) source = null;
                    reject(signal.reason || new DOMException('Aborted', 'AbortError'));
                };
                node.onended = finish;
                signal.addEventListener('abort', onAbort, { once: true });
                const off = Math.max(0, Number(startSec) || 0);
                if (Number.isFinite(durationSec) && durationSec > 0) node.start(0, off, durationSec);
                else node.start(0, off);
            });
        } finally {
            if (playback?.signal === signal) stop();
        }
    }

    function setSessionMode(mode) {
        const next = String(mode || 'off');
        stopInternal(next === 'off');
        if (next !== 'off') unlock();
        sessionMode = next;
        onModeChange?.();
        warmOnReturn(true);
    }

    function clear() {
        stop();
        sessionMode = 'off';
        contextStale = false;
        needsBounce = false;
        clockChecked = false;
        context?.close().catch(() => {});
        context = null;
    }

    return {
        start,
        play,
        playAudioBuffer,
        call,
        read,
        received,
        saved,
        stop,
        markStale,
        primeGesture,
        unlockGesture,
        togglePause,
        skipNext,
        setRate,
        getRate: () => playbackRate,
        clear,
        warmOnReturn,
        audition,
        setSessionMode,
        getSessionMode: () => sessionMode,
        isPlaying: () => !!playback,
        isCurrentSignal: (signal) => playback?.signal === signal,
        playbackInfo: () => playbackInfo ? { ...playbackInfo } : null,
        audioBusy: () => !!(pending || buffering),
        autoMode: () => !isLocked() && sessionMode !== 'off' ? sessionMode : '',
        bindTurn(id) { turnId = sessionMode === 'off' ? null : id; },
        prune: (owner, cardId, book = '') => call(owner, { action: 'prune', cardId, ...(book ? { book } : {}) }).catch(() => {}),
    };
}
