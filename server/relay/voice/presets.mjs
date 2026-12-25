/**
 * Layer 1b: Voice preset catalog (per-instance mtime-cached, zero hidden global cache),
 * dramatic performance cue tuning, spoken line punctuation, and WAV codecs/validation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { resolveUserPath } from '../../platform.mjs';
import { pickExisting } from '../../util.mjs';
import { createMtimeDirCache, resolveVoiceDataDir } from './anchors.mjs';
import { deliveries, styles as deliveryKeys } from './script.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const ttsRoot = pickExisting([
    resolveUserPath(process.env.DEPART_TTS_ROOT, { baseDir: REPO_ROOT }),
    fileURLToPath(new URL('../../../tts/', import.meta.url)),
    fileURLToPath(new URL('../../../.depart-tts.noindex/', import.meta.url)),
]);

export class SpeechError extends Error {
    constructor(code) { super('Speech unavailable'); this.code = code; }
}

/* ================================================================== */
/* Dramatic Delivery Cues & Synthesis Text Punctuation                */
/* ================================================================== */
function voicePerfConfig(override = null) {
    const vp = (override && typeof override === 'object') ? override : {};
    return {
        cues: vp.cues || {},
        seeds: vp.seeds || {},
        openings: vp.openings || {},
        alarms: vp.alarms || {},
        reactionLines: vp.reactionLines || {},
    };
}

function updateWavSize(wav) {
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt32LE(wav.length - 44, 40);
    return wav;
}

function opening(id, base, hash, openings) {
    const spec = openings[id];
    if (!spec) return base;
    const expected = spec.sha256;
    const samples = Number(spec.samples) || 0;
    const transcript = String(spec.transcript || '');
    if (!expected || !samples || hash !== expected || !base.transcript.startsWith(transcript)) return base;
    return {
        transcript,
        read: () => updateWavSize(base.read().subarray(0, 44 + 2 * samples)),
    };
}

function alarm(id, base, styleMap, hash, manifest, alarms) {
    const spec = alarms[id];
    if (!spec || hash !== spec.baseSha256 || !styleMap.scream
        || manifest?.scream?.sha256 !== spec.screamSha256) return base;
    const startSamples = Number(spec.startSamples) || 0;
    const endSamples = Number(spec.endSamples) || 0;
    return {
        transcript: base.transcript + String(spec.appendTranscript || ''),
        read() {
            const actor = base.read();
            const cue = styleMap.scream.read();
            try {
                return updateWavSize(Buffer.concat([actor, cue.subarray(44 + 2 * startSamples, 44 + 2 * endSamples)]));
            } finally {
                actor.fill(0);
                cue.fill(0);
            }
        },
    };
}

export function dramaticTakes(id, base, styleMap, hash, manifest, perfConfig = undefined) {
    const { cues, seeds, openings, alarms, reactionLines } = voicePerfConfig(perfConfig);
    if (!Object.hasOwn(cues, id) || !cues[id] || typeof cues[id] !== 'object' || Array.isArray(cues[id])) return styleMap;
    const tuned = { ...styleMap };
    for (const delivery of deliveries) {
        const take = styleMap[delivery];
        if (!take) continue;
        const source = cues[id][delivery];
        const cue = source === 'normal' ? base
            : source === 'opening' ? opening(id, base, hash, openings)
            : source === 'alarm' ? alarm(id, base, styleMap, hash, manifest, alarms)
            : styleMap[source] ?? take;
        const performance = { ...take.performance, delivery, short: cue.performance?.short };
        tuned[delivery] = {
            ...take,
            read: cue.read,
            transcript: cue.transcript,
            performance,
            seed: seeds[id]?.[delivery] ?? take.seed,
        };
        const reactionLine = reactionLines[id]?.[delivery];
        if (reactionLine) tuned[delivery].reactionLine = { ...reactionLine };
        if (delivery === 'sob') delete tuned[delivery].readBreath;
    }
    return tuned;
}

function dramaticText(delivery, text) {
    text = text.replace(/(?:…|\.{3,})+/gu, '...').replace(/\.{3}(?=\p{L})/gu, '... ')
        .replace(/([!?])\1+/g, '$1');
    if (delivery === 'gasp' || delivery === 'sob') {
        if (!text.includes('...')) text = text.replace(/^(wait|please|oh|no|sir|I know|I'm sorry|I tried),\s+/i, '$1... ');
    }
    if (delivery === 'gasp' || delivery === 'sob' || delivery === 'cry') {
        text = text.replace(/^(I|you|we|he|she|it|they)[-–—]\s*(?=\1\b)/iu, '$1... ');
    }
    if (delivery === 'scream') {
        return text.replace(/^(?:get (?:back|out|down|away)|look out|watch out|no|stop|run|help|wait|duck)(?=!)/i,
            command => command.toUpperCase());
    }
    return text;
}

function closeSpokenTail(text) {
    const trimmed = String(text || '').trimEnd();
    if (!trimmed) return trimmed;
    const match = /^(.*?)([”"'’)\]]*)$/su.exec(trimmed);
    const body = match ? match[1] : trimmed;
    const closing = match ? match[2] : '';
    if (!body || /[.!?…]$/u.test(body)) return trimmed;
    if (/[—–]$/u.test(body)) return body.replace(/[—–]+$/u, '...') + closing;
    if (/[,;:]$/u.test(body)) return body.replace(/[,;:]+$/u, '.') + closing;
    if (/[\p{L}\p{N}]$/u.test(body)) return body + '.' + closing;
    return trimmed;
}

export function spokenLine(take, text, fallbackSeed) {
    const seed = take?.performance ? take.seed : fallbackSeed;
    if (take?.performance?.delivery) text = dramaticText(take.performance.delivery, text);
    if (take?.pauseSeed === undefined || !/…|\.{3}/u.test(text)) return { text: closeSpokenTail(text), seed };
    const phrased = text.replace(/…/gu, '...')
        .replace(/(^|[.!?]\s+)((?:is|are|was|were|do|did|can|could|would|have|has|what|where|why|how|who|when)\b[^.?!,;:]{0,36})\.\.\.\s+(oh|ah|wait)\b/giu,
            (_, start, question, reaction) => start + question + '...? ' + reaction[0].toUpperCase() + reaction.slice(1))
        .replace(/\b(seconds?|minutes?|hours?|days?|weeks?|months?|years?|decades?|centuries), (?=(?:I|you|we|she|he|they|it)\b)/giu, '$1... ');
    return { text: closeSpokenTail(phrased), seed: take.pauseSeed };
}

/* ================================================================== */
/* WAV Validation, Resampling & Breath Joining                        */
/* ================================================================== */
export function validateWav(audio, max = 1024 * 1024) {
    if (audio.length > max || audio.length < 4844 || audio.toString('ascii', 0, 4) !== 'RIFF'
        || audio.toString('ascii', 8, 16) !== 'WAVEfmt ' || audio.readUInt16LE(20) !== 1
        || audio.readUInt16LE(22) !== 1 || audio.readUInt32LE(24) !== 24000
        || audio.readUInt16LE(34) !== 16 || audio.toString('ascii', 36, 40) !== 'data'
        || audio.readUInt32LE(40) !== audio.length - 44) throw new Error('Invalid speech');
    return audio;
}

export function withBreath(wav, take) {
    if (!take?.readBreath) return wav;
    let breath;
    try {
        breath = validateWav(take.readBreath(), 48044);
        validateWav(wav, 4 * 1024 * 1024);
        const joined = Buffer.concat([breath, wav.subarray(44)]);
        joined.writeUInt32LE(joined.length - 8, 4);
        joined.writeUInt32LE(joined.length - 44, 40);
        wav.fill(0);
        return joined;
    } catch { return wav; }
    finally { breath?.fill(0); }
}

function buildCanonical24kWav(pcm24kMono) {
    const even = pcm24kMono.subarray(0, pcm24kMono.length - (pcm24kMono.length % 2));
    const body = even.length >= 4800 ? even : Buffer.concat([even, Buffer.alloc(4800 - even.length)]);
    const wav = Buffer.alloc(44 + body.length);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + body.length, 4);
    wav.write('WAVEfmt ', 8, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(24000, 24);
    wav.writeUInt32LE(48000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(body.length, 40);
    body.copy(wav, 44);
    return validateWav(wav, 4 * 1024 * 1024);
}

export function normalizeAudioTo24kWav(rawBytes) {
    if (!Buffer.isBuffer(rawBytes) || rawBytes.length < 4) throw new SpeechError('worker_audio');
    if (rawBytes.length < 44 || rawBytes.toString('ascii', 0, 4) !== 'RIFF' || rawBytes.toString('ascii', 8, 12) !== 'WAVE') {
        return buildCanonical24kWav(rawBytes);
    }
    let offset = 12;
    let hasFmt = false;
    let channels = 1;
    let sampleRate = 24000;
    let bits = 16;
    let fmt = 1;
    let data = null;
    while (offset + 8 <= rawBytes.length) {
        const id = rawBytes.toString('ascii', offset, offset + 4);
        const size = rawBytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        if (id === 'fmt ' && size >= 16 && start + size <= rawBytes.length) {
            hasFmt = true;
            fmt = rawBytes.readUInt16LE(start);
            channels = rawBytes.readUInt16LE(start + 2);
            sampleRate = rawBytes.readUInt32LE(start + 4);
            bits = rawBytes.readUInt16LE(start + 14);
        } else if (id === 'data' && !data) {
            data = rawBytes.subarray(start, Math.min(rawBytes.length, start + size));
        }
        offset = start + size + (size % 2);
    }
    const validBits = fmt === 3 ? bits === 32 : (bits === 8 || bits === 16 || bits === 24 || bits === 32);
    if (!hasFmt || !data || (fmt !== 1 && fmt !== 3) || !validBits || channels < 1 || channels > 2 || !(sampleRate > 0)) {
        throw new SpeechError('worker_audio');
    }
    if (fmt === 1 && bits === 16 && channels === 1 && sampleRate === 24000) return buildCanonical24kWav(data);
    const bps = bits / 8;
    const stride = bps * channels;
    const frames = Math.floor(data.length / stride);
    if (frames <= 0) throw new SpeechError('worker_audio');
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let ch = 0; ch < channels; ch++) {
            const p = i * stride + ch * bps;
            if (fmt === 3) sum += data.readFloatLE(p);
            else if (bits === 8) sum += (data.readUInt8(p) - 128) / 128;
            else if (bits === 16) sum += data.readInt16LE(p) / 32768;
            else if (bits === 24) sum += ((data.readUInt8(p) | (data.readUInt8(p + 1) << 8) | (data.readInt8(p + 2) << 16)) / 8388608);
            else sum += data.readInt32LE(p) / 2147483648;
        }
        mono[i] = sum / channels;
    }
    const outFrames = sampleRate === 24000 ? frames : Math.max(1, Math.round(frames * (24000 / sampleRate)));
    const outPcm = Buffer.alloc(outFrames * 2);
    for (let i = 0; i < outFrames; i++) {
        const pos = sampleRate === 24000 ? i : (i * (frames - 1)) / Math.max(1, outFrames - 1);
        const lo = Math.floor(pos);
        const hi = Math.min(frames - 1, lo + 1);
        const f = pos - lo;
        const s = Math.max(-0.99, Math.min(0.99, mono[lo] * (1 - f) + mono[hi] * f));
        outPcm.writeInt16LE(Math.round(s * 32767), i * 2);
    }
    return buildCanonical24kWav(outPcm);
}

export function silentRefWav() {
    return buildCanonical24kWav(Buffer.alloc(480));
}

/* ================================================================== */
/* Per-Instance Preset Catalog (Zero Global Mutable Cache)            */
/* ================================================================== */
function validRecording(take) {
    return take && /^[a-z0-9-]+\.wav$/i.test(take.audio) && /^[a-f0-9]{64}$/.test(take.sha256);
}

function readRecording(take, dir) {
    const buffer = validateWav(fs.readFileSync(path.join(dir, take.audio)));
    if (createHash('sha256').update(buffer).digest('hex') !== take.sha256) throw new Error('Preset changed');
    return buffer;
}

function validTake(take) {
    return validRecording(take) && typeof take.spokenTranscript === 'string' && take.spokenTranscript.length > 0 && take.spokenTranscript.length <= 300;
}

function checkedTake(take, tuned, dir) {
    if (!validTake(take)) return null;
    const { seed, temperature, top_p, short } = take;
    if (tuned && (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff
        || !Number.isFinite(temperature) || temperature <= 0 || temperature > 2
        || !Number.isFinite(top_p) || top_p <= 0 || top_p > 1
        || (short && (!Number.isInteger(short.endSample) || short.endSample < 6000
            || !short.transcript || !take.spokenTranscript.startsWith(short.transcript))))) return null;
    return {
        transcript: take.spokenTranscript,
        seed: tuned ? seed : Number.parseInt(take.sha256.slice(0, 8), 16),
        ...(tuned && Number.isInteger(take.pauseSeed) && take.pauseSeed >= 0 && take.pauseSeed <= 0xffffffff
            && { pauseSeed: take.pauseSeed }),
        ...(tuned && { performance: { temperature, top_p, short } }),
        read: () => readRecording(take, dir),
        ...(validRecording(take.reaction) && { readReaction: () => readRecording(take.reaction, dir) }),
        ...(validRecording(take.breath) && { readBreath: () => readRecording(take.breath, dir) }),
    };
}

function parseRawPresetsDir(resolvedDir) {
    const refPath = path.join(resolvedDir, 'references.json');
    const manifest = JSON.parse(fs.readFileSync(refPath, 'utf8'));
    return Object.values(manifest).flatMap(p => {
        if (!validTake(p?.solo) || !/^[a-z0-9-]{1,32}$/i.test(p.id)) return [];
        const take = p.performance ?? p.solo;
        const base = checkedTake(take, !!p.performance || take.seed !== undefined, resolvedDir);
        if (!base) return [];
        const audition = checkedTake(p.audition, false, resolvedDir);
        const rawStyles = {};
        for (const key of deliveryKeys) {
            const alternate = checkedTake(p.styles?.[key], true, resolvedDir);
            if (alternate) rawStyles[key] = alternate;
        }
        return [{
            id: p.id,
            base,
            rawStyles,
            manifestStyles: p.styles,
            hash: take.sha256,
            pronunciation: p.pronunciation || '',
            defaultFor: typeof p.defaultFor === 'string' ? p.defaultFor.trim() : '',
            forPlayer: p.forPlayer === true,
            hasPerformance: !!p.performance,
            audition,
        }];
    });
}

export function presetsForRules(rawList, worldRules = undefined) {
    const scoped = worldRules !== undefined;
    const allowDefaults = !scoped || (!!worldRules?.enabled && worldRules.voicePresets?.allowDefaultPresets !== false);
    const allowedIds = Array.isArray(worldRules?.voicePresets?.allowedIds)
        ? new Set(worldRules.voicePresets.allowedIds)
        : null;
    const perfConfig = worldRules?.enabled ? (worldRules.voicePerformance || null) : null;

    return rawList.flatMap(p => {
        if (!p.forPlayer) {
            if (!allowDefaults) return [];
            if (allowedIds && !allowedIds.has(p.id)) return [];
        }
        const hasStyles = Object.keys(p.rawStyles).length > 0;
        return [{
            ...p.base,
            id: p.id,
            pronunciation: p.pronunciation,
            defaultFor: p.defaultFor,
            forPlayer: p.forPlayer,
            ...(hasStyles && { styles: dramaticTakes(p.id, p.base, p.rawStyles, p.hash, p.manifestStyles, perfConfig) }),
            ...(p.hasPerformance && { referenceHash: p.hash }),
            ...(p.audition && { readAudition: p.audition.read }),
        }];
    });
}

/** Per-relay instance preset catalog with isolated mtime cache (zero hidden global state). */
export function createPresetCatalog(dir = '') {
    const loadRaw = createMtimeDirCache({
        resolveDir: () => resolveVoiceDataDir('DEPART_VOICE_PRESETS_DIR', 'voice-presets', dir),
        fileName: 'references.json',
        empty: () => [],
        parse: (resolvedDir) => parseRawPresetsDir(resolvedDir),
    });

    return {
        presets: (worldRules = undefined) => presetsForRules(loadRaw(), worldRules),
        listIds: () => loadRaw().map(p => p.id),
    };
}

export function listPresetIds(dir = '') {
    return createPresetCatalog(dir).listIds();
}
