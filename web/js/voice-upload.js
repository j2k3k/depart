/**
 * Mobile-first pure-JS audio upload, trim, 2-pole Butterworth LPF + 24 kHz mono PCM16 WAV encoder,
 * and feature-detected HTTPS-only MediaRecorder capture.
 *
 * Non-negotiable invariants:
 *  - Zero `<audio>` tags and zero `blob:` URLs (all previews play via `voice-audio.js` `AudioContext`
 *    to preserve iOS Silent Mode audibility and zero Lock Screen "Now Playing" leakage).
 *  - Pure-JS Float32 downmix + resampling (~50 LOC) avoids iOS Safari `OfflineAudioContext` quirks
 *    and lets us `.fill(0)` typed arrays deterministically on close, pagehide, or Gate lock.
 */
import { isAppLocked } from './gate-ui.js';
import { html } from './html.js';

const VOICE_UPLOAD_ACCEPT = 'audio/*,.wav,.mp3,.m4a,.mp4,.aac,.caf,.flac,.ogg,.webm,audio/mp4,audio/x-m4a,audio/mpeg,audio/wav,audio/aac,audio/x-caf,audio/ogg,audio/webm';
const MAX_COMPRESSED_FILE_BYTES = 5 * 1024 * 1024;
const MAX_WAV_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SOURCE_SECONDS = 180;
const TARGET_RATE = 24000;
const MIN_CLIP_SEC = 2.0;

export function canRecordMic() {
    return Boolean(
        globalThis.window?.isSecureContext
        && globalThis.navigator?.mediaDevices?.getUserMedia
        && typeof globalThis.MediaRecorder === 'function',
    );
}

function measureMonoSignal(samples) {
    const len = samples?.length || 0;
    if (!len) return { mean: 0, peak: 0, rms: 0, isSilent: true };
    let mean = 0;
    for (let i = 0; i < len; i++) mean += Number.isFinite(samples[i]) ? samples[i] : 0;
    mean /= len;
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
        const v = (Number.isFinite(samples[i]) ? samples[i] : 0) - mean;
        const a = Math.abs(v);
        if (a > peak) peak = a;
        sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / len);
    return { mean, peak, rms, isSilent: !Number.isFinite(peak) || !Number.isFinite(rms) || peak < 0.005 || rms < 0.001 };
}

/**
 * Pure-JS 2-pole Butterworth low-pass anti-aliasing filter (10.8 kHz cutoff when srcRate > 24 kHz)
 * + linear resampler -> canonical 44-byte 24 kHz mono PCM16 WAV.
 * Runs synchronously in <5 ms on mobile over a 2–15s slice and checks silence parity with server.
 */
export function encodeCanonicalWav24k(monoInput, srcRate, { startSec = 0, durationSec = null, minSec = MIN_CLIP_SEC, maxSec = 15.0 } = {}) {
    if (!(monoInput instanceof Float32Array) || !monoInput.length || !(srcRate >= 8000 && srcRate <= 192000)) {
        throw new Error('Invalid audio sample buffer.');
    }
    const startIdx = Math.max(0, Math.min(monoInput.length, Math.floor(Math.max(0, startSec) * srcRate)));
    const rawDur = durationSec != null ? Number(durationSec) : ((monoInput.length - startIdx) / srcRate);
    const dur = Math.min(maxSec, Math.max(0, rawDur), (monoInput.length - startIdx) / srcRate);
    if (dur < minSec - 0.001) {
        throw new Error(`Audio clip must be at least ${minSec} seconds long.`);
    }
    const srcLen = Math.min(monoInput.length - startIdx, Math.max(1, Math.round(dur * srcRate)));
    const expectedOutFrames = srcRate === TARGET_RATE
        ? srcLen
        : Math.max(1, Math.round(srcLen * (TARGET_RATE / srcRate)));
    if (expectedOutFrames < Math.round(minSec * TARGET_RATE)) {
        throw new Error(`Audio clip must be at least ${minSec} seconds long.`);
    }
    const filtered = new Float32Array(srcLen);
    try {
        if (srcRate > TARGET_RATE) {
            // 2-pole Butterworth low-pass at 10.8 kHz to prevent aliasing foldback before downsampling.
            const omega = (2 * Math.PI * 10800) / srcRate;
            const sn = Math.sin(omega);
            const cs = Math.cos(omega);
            const alpha = sn / Math.SQRT2;
            const b0 = (1 - cs) / 2;
            const b1 = 1 - cs;
            const b2 = (1 - cs) / 2;
            const a0 = 1 + alpha;
            const a1 = -2 * cs;
            const a2 = 1 - alpha;
            const nb0 = b0 / a0, nb1 = b1 / a0, nb2 = b2 / a0, na1 = a1 / a0, na2 = a2 / a0;
            let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
            for (let i = 0; i < srcLen; i++) {
                const x0 = Number.isFinite(monoInput[startIdx + i]) ? monoInput[startIdx + i] : 0;
                const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
                filtered[i] = y0;
                x2 = x1; x1 = x0; y2 = y1; y1 = y0;
            }
        } else {
            for (let i = 0; i < srcLen; i++) {
                const v = monoInput[startIdx + i];
                filtered[i] = Number.isFinite(v) ? v : 0;
            }
        }

        const outFrames = srcRate === TARGET_RATE
            ? srcLen
            : Math.max(1, Math.round(srcLen * (TARGET_RATE / srcRate)));
        const resampled = srcRate === TARGET_RATE ? filtered : new Float32Array(outFrames);
        try {
            if (resampled !== filtered) {
                const scale = (srcLen - 1) / Math.max(1, outFrames - 1);
                for (let i = 0; i < outFrames; i++) {
                    const pos = i * scale;
                    const lo = Math.floor(pos);
                    const hi = Math.min(srcLen - 1, lo + 1);
                    const f = pos - lo;
                    resampled[i] = filtered[lo] * (1 - f) + filtered[hi] * f;
                }
            }
            const { mean, peak, isSilent } = measureMonoSignal(resampled);
            if (isSilent) {
                throw new Error('This clip sounds silent or too quiet. Pick a louder clip or speak closer to the mic.');
            }
            for (let i = 0; i < outFrames; i++) resampled[i] -= mean;
            const gain = peak < 0.5 ? (0.87 / peak) : Math.min(1.0, 0.87 / peak);
            const dataBytes = outFrames * 2;
            const wav = new Uint8Array(44 + dataBytes);
            const view = new DataView(wav.buffer);
            const writeAscii = (off, str) => { for (let i = 0; i < str.length; i++) wav[off + i] = str.charCodeAt(i); };
            writeAscii(0, 'RIFF');
            view.setUint32(4, 36 + dataBytes, true);
            writeAscii(8, 'WAVEfmt ');
            view.setUint32(16, 16, true);
            view.setUint16(20, 1, true);
            view.setUint16(22, 1, true);
            view.setUint32(24, TARGET_RATE, true);
            view.setUint32(28, TARGET_RATE * 2, true);
            view.setUint16(32, 2, true);
            view.setUint16(34, 16, true);
            writeAscii(36, 'data');
            view.setUint32(40, dataBytes, true);
            for (let i = 0; i < outFrames; i++) {
                const s = Math.max(-0.99, Math.min(0.99, resampled[i] * gain));
                view.setInt16(44 + i * 2, Math.round(s * 32767), true);
            }
            return { wav, durationSec: Math.round((outFrames / TARGET_RATE) * 100) / 100 };
        } finally {
            if (resampled !== filtered) resampled.fill(0);
        }
    } finally {
        filtered.fill(0);
    }
}

function uint8ToBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

async function decodeAudioBlob(blob, fileName = '') {
    const isWav = /\.wav$/i.test(fileName) || blob.type === 'audio/wav' || blob.type === 'audio/x-wav';
    const maxFileBytes = isWav ? MAX_WAV_FILE_BYTES : MAX_COMPRESSED_FILE_BYTES;
    if (blob.size > maxFileBytes) {
        throw new Error(`File is too large (${(blob.size / 1048576).toFixed(1)} MB). Pick a shorter clip under ${Math.round(maxFileBytes / 1048576)} MB.`);
    }
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) throw new Error('Audio decoding is not supported in this browser.');
    const rawBuf = await blob.arrayBuffer();
    const ctx = new Ctor();
    try {
        let decoded;
        try {
            decoded = await ctx.decodeAudioData(rawBuf.slice(0));
        } catch {
            if (/\.ogg$|\.opus$/i.test(fileName) || /ogg|opus/i.test(blob.type || '')) {
                throw new Error('iPhone Safari can’t decode .ogg files directly — share as .m4a (Voice Memos), .mp3, or .wav instead.');
            }
            throw new Error('Could not decode this audio file. Try an .m4a, .mp3, or .wav clip.');
        }
        const sr = decoded.sampleRate;
        const maxFrames = Math.min(decoded.length, Math.floor(MAX_SOURCE_SECONDS * sr));
        const channels = Math.max(1, decoded.numberOfChannels);
        const mono = new Float32Array(maxFrames);
        for (let ch = 0; ch < channels; ch++) {
            const chData = decoded.getChannelData(ch);
            for (let i = 0; i < maxFrames; i++) mono[i] += chData[i] / channels;
        }
        const durationSec = Math.round((maxFrames / sr) * 100) / 100;
        return {
            mono,
            sampleRate: sr,
            durationSec,
            audioBuffer: decoded,
            dispose() {
                mono.fill(0);
                try {
                    for (let ch = 0; ch < decoded.numberOfChannels; ch++) decoded.getChannelData(ch).fill(0);
                } catch { /* ignore detached buffers */ }
            },
        };
    } finally {
        ctx.close?.().catch?.(() => {});
    }
}

function pickRecorderMime() {
    if (typeof globalThis.MediaRecorder?.isTypeSupported !== 'function') return '';
    for (const mime of ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']) {
        if (globalThis.MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return '';
}

export function openVoiceUploadModal({
    openModal,
    audio,
    uploadRequest,
    toast,
    title = 'Upload voice clip',
    maxDurationSec = 15,
    onStaged,
}) {
    let loaded = null;
    let startSec = 0;
    let lenSec = Math.min(10, maxDurationSec);
    let transcript = '';
    let busy = false;
    let recording = false;
    let acquiringMic = false;
    let ignoreNextStop = false;
    let closed = false;
    let handingOff = false;
    let recorder = null;
    let recStream = null;
    let recTimer = null;
    let recElapsed = 0;
    let errText = '';
    let bodyEl = null;
    let ui = null;
    let uploadCtl = null;

    function stopMic({ discard = false } = {}) {
        clearInterval(recTimer);
        recTimer = null;
        recording = false;
        if (discard) ignoreNextStop = true;
        const activeRec = recorder;
        recorder = null;
        try { if (activeRec && activeRec.state !== 'inactive') activeRec.stop(); } catch { /* ignore */ }
        if (recStream) {
            for (const t of recStream.getTracks()) { try { t.stop(); } catch { /* ignore */ } }
            recStream = null;
        }
    }

    function clearLoaded() {
        loaded?.dispose?.();
        loaded = null;
        startSec = 0;
        lenSec = Math.min(10, maxDurationSec);
    }

    async function loadDecodedBlob(blob, fileName, shortLabel, fallbackErr) {
        if (closed || isAppLocked()) return;
        errText = '';
        busy = true;
        render();
        try {
            const next = await decodeAudioBlob(blob, fileName);
            if (closed || isAppLocked()) {
                next.dispose();
                return;
            }
            if (next.durationSec < MIN_CLIP_SEC) {
                next.dispose();
                throw new Error(`${shortLabel} too short (${next.durationSec.toFixed(1)}s). Pick at least ${MIN_CLIP_SEC}s.`);
            }
            const sig = measureMonoSignal(next.mono);
            if (next.durationSec <= maxDurationSec ? sig.isSilent : (!Number.isFinite(sig.peak) || sig.peak < 0.005)) {
                next.dispose();
                throw new Error('This clip sounds silent or too quiet. Pick a louder clip or speak closer to the mic.');
            }
            clearLoaded();
            loaded = next;
            startSec = 0;
            lenSec = Math.min(maxDurationSec, loaded.durationSec);
        } catch (err) {
            errText = err?.message || fallbackErr;
        } finally {
            busy = false;
            if (!closed) render();
        }
    }

    function render() {
        if (closed || !bodyEl || !ui) return;
        const needsTrim = loaded && loaded.durationSec > maxDurationSec;
        const maxStart = loaded ? Math.max(0, Math.floor((loaded.durationSec - MIN_CLIP_SEC) * 10) / 10) : 0;
        const availLen = loaded ? Math.min(maxDurationSec, Math.max(MIN_CLIP_SEC, Math.floor((loaded.durationSec - startSec) * 10) / 10)) : maxDurationSec;
        if (lenSec > availLen) lenSec = availLen;

        bodyEl.innerHTML = String(html`
            <div class="dep-stack-sm">
                <div class="dep-muted dep-text-xs">Choose a clean spoken clip (${String(MIN_CLIP_SEC)}–${String(maxDurationSec)}s). Audio is decoded right on your device into plain 24 kHz speech samples — no raw file bytes or metadata ever reach the server.</div>
                <div class="dep-row-wrap">
                    <label class="dep-btn dep-btn-sm dep-clickable ${busy || recording || acquiringMic ? 'is-disabled' : ''}">
                        Choose audio file
                        <input id="vuFile" type="file" accept="${VOICE_UPLOAD_ACCEPT}" hidden ${busy || recording || acquiringMic ? 'disabled' : ''} />
                    </label>
                    ${canRecordMic() && html`<button id="btnVuMic" type="button" class="dep-btn dep-btn-sm ${recording ? 'dep-btn-danger' : ''}" ${busy || acquiringMic ? 'disabled' : ''}>${recording ? `Stop recording (${String(recElapsed)}s / ${String(maxDurationSec)}s)` : (acquiringMic ? 'Starting mic…' : 'Record clip')}</button>`}
                </div>
                ${loaded && html`<div class="dep-card dep-card-compact dep-stack-sm">
                    <div class="dep-card-row">
                        <strong id="vuDurHdr">Clip ready · ${String(needsTrim ? lenSec.toFixed(1) : loaded.durationSec.toFixed(1))}s${needsTrim ? ` (of ${loaded.durationSec.toFixed(1)}s)` : ''}</strong>
                        <button id="btnVuPlay" type="button" class="dep-chip" ${busy ? 'disabled' : ''}>Play preview</button>
                    </div>
                    ${needsTrim && html`<div class="dep-stack-xs">
                        <label class="dep-voice-trim-row"><span>Start</span><input id="vuStart" type="range" min="0" max="${String(maxStart)}" step="0.1" value="${String(startSec)}" /><span id="vuStartVal" class="dep-mono dep-text-2xs">${startSec.toFixed(1)}s</span></label>
                        <label class="dep-voice-trim-row"><span>Length</span><input id="vuLen" type="range" min="${String(MIN_CLIP_SEC)}" max="${String(availLen)}" step="0.1" value="${String(lenSec)}" /><span id="vuLenVal" class="dep-mono dep-text-2xs">${lenSec.toFixed(1)}s</span></label>
                    </div>`}
                    <div class="dep-field">
                        <label for="vuTranscript">Spoken words in clip (optional)</label>
                        <input id="vuTranscript" class="dep-input" maxlength="300" placeholder="What is spoken in this clip…" value="${transcript}" />
                        <div class="dep-muted dep-text-2xs">Optional transcript makes voice cloning noticeably sharper.</div>
                    </div>
                </div>`}
                ${errText && html`<div class="dep-setup-msg is-err">${errText}</div>`}
            </div>`);

        bodyEl.querySelector('#vuFile')?.addEventListener('change', (e) => {
            const file = e.target?.files?.[0];
            if (e.target) e.target.value = '';
            if (file) void loadDecodedBlob(file, file.name, 'Clip', 'Could not read audio file.');
        });

        bodyEl.querySelector('#btnVuMic')?.addEventListener('click', async () => {
            if (recording) { stopMic({ discard: false }); return; }
            if (acquiringMic || busy || closed) return;
            acquiringMic = true;
            errText = '';
            render();
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                if (closed || document.hidden || isAppLocked()) {
                    for (const t of stream.getTracks()) { try { t.stop(); } catch { /* ignore */ } }
                    acquiringMic = false;
                    return;
                }
                recStream = stream;
                acquiringMic = false;
                ignoreNextStop = false;
                const mime = pickRecorderMime();
                const chunks = [];
                const MR = globalThis.MediaRecorder;
                const mr = mime ? new MR(recStream, { mimeType: mime }) : new MR(recStream);
                const mrMime = mr.mimeType || mime || 'audio/mp4';
                recorder = mr;
                mr.ondataavailable = (ev) => { if (ev.data?.size) chunks.push(ev.data); };
                mr.onstop = () => {
                    const skip = ignoreNextStop || closed || document.hidden || isAppLocked();
                    ignoreNextStop = false;
                    stopMic({ discard: false });
                    if (skip) return;
                    const blob = new Blob(chunks, { type: mrMime });
                    if (!blob.size) { render(); return; }
                    void loadDecodedBlob(blob, 'mic-clip', 'Recording', 'Could not process recording.');
                };
                recElapsed = 0;
                recording = true;
                mr.start();
                recTimer = setInterval(() => {
                    recElapsed++;
                    if (recElapsed >= maxDurationSec) { stopMic({ discard: false }); return; }
                    const micBtn = bodyEl?.querySelector('#btnVuMic');
                    if (micBtn) micBtn.textContent = `Stop recording (${recElapsed}s / ${maxDurationSec}s)`;
                }, 1000);
                render();
            } catch {
                acquiringMic = false;
                stopMic({ discard: true });
                errText = 'Microphone permission was blocked or unavailable.';
                if (!closed) render();
            }
        });

        bodyEl.querySelector('#btnVuPlay')?.addEventListener('click', () => {
            if (!loaded?.audioBuffer) return;
            void audio.playAudioBuffer(loaded.audioBuffer, {
                startSec: needsTrim ? startSec : 0,
                durationSec: needsTrim ? lenSec : loaded.durationSec,
            }).catch(() => {});
        });

        const syncTrimDom = () => {
            if (!loaded) return;
            const nextAvail = Math.min(maxDurationSec, Math.max(MIN_CLIP_SEC, Math.round((loaded.durationSec - startSec) * 10) / 10));
            if (lenSec > nextAvail) lenSec = nextAvail;
            const startOut = bodyEl.querySelector('#vuStartVal');
            const lenInp = bodyEl.querySelector('#vuLen');
            const lenOut = bodyEl.querySelector('#vuLenVal');
            const hdr = bodyEl.querySelector('#vuDurHdr');
            if (startOut) startOut.textContent = `${startSec.toFixed(1)}s`;
            if (lenInp) { lenInp.max = String(nextAvail); lenInp.value = String(lenSec); }
            if (lenOut) lenOut.textContent = `${lenSec.toFixed(1)}s`;
            if (hdr) hdr.textContent = `Clip ready · ${lenSec.toFixed(1)}s (of ${loaded.durationSec.toFixed(1)}s)`;
        };
        bodyEl.querySelector('#vuStart')?.addEventListener('input', (e) => { startSec = Number(e.target.value) || 0; syncTrimDom(); });
        bodyEl.querySelector('#vuLen')?.addEventListener('input', (e) => { lenSec = Number(e.target.value) || MIN_CLIP_SEC; syncTrimDom(); });
        bodyEl.querySelector('#vuTranscript')?.addEventListener('input', (e) => {
            transcript = e.target.value || '';
        });

        ui.setButtons([
            { label: 'Cancel', onClick: (close) => close({ force: true }) },
            {
                label: busy ? 'Uploading…' : 'Upload & preview',
                primary: true,
                disabled: busy || recording || acquiringMic || !loaded,
                onClick: async (close) => {
                    if (!loaded || busy || closed) return;
                    audio?.unlockGesture?.();
                    errText = '';
                    busy = true;
                    render();
                    let wavBytes = null;
                    try {
                        const encoded = encodeCanonicalWav24k(loaded.mono, loaded.sampleRate, {
                            startSec: needsTrim ? startSec : 0,
                            durationSec: needsTrim ? lenSec : loaded.durationSec,
                            minSec: MIN_CLIP_SEC,
                            maxSec: maxDurationSec,
                        });
                        wavBytes = encoded.wav;
                        const wavBase64 = uint8ToBase64(wavBytes);
                        uploadCtl = new AbortController();
                        const res = await uploadRequest({
                            wavBase64,
                            clipTranscript: transcript.trim(),
                        }, uploadCtl.signal);
                        if (closed) return;
                        clearLoaded();
                        handingOff = true;
                        close({ force: true });
                        onStaged?.(res);
                    } catch (err) {
                        if (!closed && err?.name !== 'AbortError') {
                            errText = err?.message || 'Could not upload audio clip.';
                            toast?.(errText, 'error');
                        }
                        busy = false;
                        if (!closed) render();
                    } finally {
                        wavBytes?.fill(0);
                        uploadCtl = null;
                    }
                },
            },
        ]);
    }

    const onVisibility = () => {
        if (!globalThis.document?.hidden) return;
        stopMic({ discard: true });
        audio?.stop?.();
        if (!closed) render();
    };
    const onPageHide = () => {
        uploadCtl?.abort();
        stopMic({ discard: true });
        audio?.stop?.();
        clearLoaded();
    };
    globalThis.document?.addEventListener?.('visibilitychange', onVisibility);
    globalThis.window?.addEventListener?.('pagehide', onPageHide);

    return openModal({
        title,
        bodyHtml: '',
        buttons: [],
        onClose: () => {
            closed = true;
            globalThis.document?.removeEventListener?.('visibilitychange', onVisibility);
            globalThis.window?.removeEventListener?.('pagehide', onPageHide);
            uploadCtl?.abort();
            stopMic({ discard: true });
            if (!handingOff) audio?.stop?.();
            clearLoaded();
            bodyEl = null;
            ui = null;
        },
        onMount: (body, apiModal) => {
            bodyEl = body;
            ui = apiModal;
            render();
        },
    });
}
