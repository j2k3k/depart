/**
 * Shared Test Fixtures for Depart Server, Voice, Web UI, and Browser E2E Suites.
 *
 * Centralizes fake KoboldCpp HTTP servers, PCM WAV builders, 1x1 PNG builders,
 * FakeAudioContext / iOS audioSession harnesses, and reusable World Rules test fixtures.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDepartServer } from '../../server/app.mjs';
import { normalizeVoiceArchetypes, matchArchetypeVoice, archetypeIntroductions } from '../../server/relay/voice/archetypes.mjs';

/** Valid 1x1 dark-blue PNG (67 bytes) for real browser <img> E2E and image API fixtures. */
export function createTinyPng() {
    return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
    );
}

/** Builds a valid uncompressed PCM16 RIFF/WAVE buffer. */
export function makePcmWav({ frames = 24000, sampleRate = 24000, channels = 1, fillByte = 0x19 } = {}) {
    const dataBytes = frames * channels * 2;
    const wav = Buffer.alloc(44 + dataBytes, fillByte);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + dataBytes, 4);
    wav.write('WAVEfmt ', 8, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(channels, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * channels * 2, 28);
    wav.writeUInt16LE(channels * 2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(dataBytes, 40);
    return wav;
}

/** Creates an isolated temporary storybook directory with valid PCM WAVs + manifest.json. */
export function setupTempStorybook(tmpDir, ids) {
    const sbDir = path.join(tmpDir, 'storybook');
    fs.mkdirSync(sbDir, { recursive: true });
    const manifest = {};
    for (const id of ids) {
        const wav = makePcmWav({ frames: 24000, sampleRate: 24000, channels: 1, fillByte: 0x19 });
        fs.writeFileSync(path.join(sbDir, `${id}.wav`), wav);
        manifest[id] = {
            transcript: 'Listen carefully, can you hear that sound by the door?',
            sha256: crypto.createHash('sha256').update(wav).digest('hex'),
        };
    }
    fs.writeFileSync(path.join(sbDir, 'manifest.json'), JSON.stringify(manifest));
    return sbDir;
}

/**
 * Starts an ephemeral loopback fake KoboldCpp HTTP server.
 * Supports configurable streaming chunks, optional inter-chunk delay (for live reveal E2E),
 * and full admin/perf/tokencount/detokenize endpoints.
 */
export function startFakeKobold({
    model = 'koboldcpp/glistening-gem-31b-v2.2',
    nCtx = 32768,
    chatTemplate = '',
    supportSaveState = false,
    streamChunks = null,
    streamDelayMs = 0,
    completionText = '\n',
    detokenizeResult = 'Ja',
    onCompletion = null,
} = {}) {
    const requests = [];
    let lastSeed = 0;
    let stateTokens = supportSaveState ? 4096 : 0;
    let gens = supportSaveState ? 10 : 0;
    let saved = false;
    let saveCalls = 0;
    let loadCalls = 0;
    let turnNum = 0;
    let currentDelayMs = streamDelayMs;
    let currentStreamChunks = streamChunks;

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = null;
            try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
            requests.push({ method: req.method, url: req.url, body });

            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: model }));
            }
            if (req.url === '/props') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    ...(chatTemplate ? { chat_template: chatTemplate } : {}),
                    default_generation_settings: { n_ctx: nCtx },
                }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    idle: true, queue: 0, quiet: true, total_gens: gens,
                    last_seed: lastSeed, last_input_count: 1, last_token_count: 1,
                }));
            }
            if (req.url === '/api/admin/check_state') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    success: true,
                    old_states: [{ tokens: saved ? 4096 : 0, size: saved ? 128 * 1024 * 1024 : 0 }],
                    new_tokens: stateTokens,
                    new_state_size: stateTokens ? (supportSaveState ? 128 * 1024 * 1024 : 1024) : 0,
                }));
            }
            if (supportSaveState && req.url === '/api/admin/save_state') {
                saveCalls++; saved = true;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true, new_tokens: 4096, new_state_size: 128 * 1024 * 1024 }));
            }
            if (supportSaveState && req.url === '/api/admin/load_state') {
                loadCalls++;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true, new_tokens: 4096 }));
            }
            if (req.url === '/api/admin/clear_state' || req.url === '/api/extra/abort') {
                if (req.url === '/api/admin/clear_state') saved = false;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true, ok: true }));
            }
            if (req.url === '/api/extra/tokencount') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ value: 2, ids: [1, 42] }));
            }
            if (req.url === '/api/extra/detokenize') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: detokenizeResult }));
            }
            if (req.url === '/api/v1/generate') {
                gens++;
                lastSeed = body?.sampler_seed ?? 1;
                stateTokens = 2;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ results: [{ text: ' ' }] }));
            }
            if (req.url === '/v1/completions') {
                gens++;
                if (!supportSaveState) stateTokens = 128;
                onCompletion?.(body);
                if (body?.stream) {
                    turnNum++;
                    const n = turnNum;
                    const parts = typeof currentStreamChunks === 'function'
                        ? currentStreamChunks(n, body)
                        : (Array.isArray(currentStreamChunks)
                            ? currentStreamChunks
                            : ['The harbour lantern ', 'burns bright.']);
                    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
                    if (currentDelayMs > 0 && parts.length > 1) {
                        let i = 0;
                        const sendNext = () => {
                            if (res.writableEnded || res.destroyed) return;
                            if (i < parts.length) {
                                res.write(`data: ${JSON.stringify({ choices: [{ text: parts[i++] }] })}\n\n`);
                                if (i < parts.length) setTimeout(sendNext, currentDelayMs);
                                else setTimeout(() => { if (!res.writableEnded) res.end('data: [DONE]\n\n'); }, currentDelayMs);
                            }
                        };
                        sendNext();
                        return;
                    }
                    for (const part of parts) {
                        res.write(`data: ${JSON.stringify({ choices: [{ text: part }] })}\n\n`);
                    }
                    return res.end('data: [DONE]\n\n');
                }
                const text = typeof completionText === 'function' ? completionText(body) : completionText;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });

    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => resolve({
            port: server.address().port,
            requests,
            get saveCalls() { return saveCalls; },
            get loadCalls() { return loadCalls; },
            setStreamDelayMs(ms) { currentDelayMs = Number(ms) || 0; },
            setStreamChunks(fnOrArr) { currentStreamChunks = fnOrArr; },
            close: () => new Promise(r => { server.close(r); server.closeAllConnections?.(); }),
        }));
    });
}

/**
 * Installs minimal fake `window`, `document`, `navigator.audioSession`, and `AudioContext`
 * globals for testing Web Audio voice playback without a browser.
 */
export function installFakeAudioEnv({
    initialState = 'suspended',
    decodeAudioData = null,
    onStart = null,
    onStop = null,
    autoEndMs = 0,
    withAudioSession = true,
} = {}) {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNavigator = globalThis.navigator;

    const events = [];
    const sessionHistory = [];
    const playedBuffers = [];
    const stoppedNodes = [];
    const activeNodes = [];
    let sessionType = 'auto';

    const fakeAudioSession = {
        get type() { return sessionType; },
        set type(v) { sessionType = v; sessionHistory.push(v); events.push(`session:${v}`); },
    };

    class FakeAudioContext {
        constructor() {
            events.push(`ctx:new:${sessionType}`);
            this.state = initialState;
            this.sampleRate = 24000;
            this.currentTime = 0;
            this.destination = { id: 'dest' };
        }
        async resume() { this.state = 'running'; events.push('ctx:resume'); }
        async suspend() { this.state = 'suspended'; events.push('ctx:suspend'); }
        async close() { this.state = 'closed'; events.push('ctx:close'); }
        createBuffer(channels, length, sampleRate = 24000) {
            const data = new Float32Array(length);
            return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: () => data };
        }
        async decodeAudioData(ab) {
            if (decodeAudioData) return decodeAudioData(ab, this);
            const bytes = new Uint8Array(ab);
            const samples = Math.max(1, Math.floor(bytes.length / 2));
            const buf = this.createBuffer(1, samples, 24000);
            const ch = buf.getChannelData(0);
            for (let i = 0; i < samples; i++) ch[i] = 0.5;
            return buf;
        }
        createBufferSource() {
            const destRef = this.destination;
            const node = {
                buffer: null,
                playbackRate: { value: 1 },
                connectedTo: null,
                onended: null,
                stopped: false,
                connect(dest) { this.connectedTo = dest; },
                disconnect() { this.connectedTo = null; },
                stop() {
                    this.stopped = true;
                    stoppedNodes.push(this);
                    onStop?.(this);
                },
                start(when = 0, offset = 0, duration) {
                    const ch = this.buffer?.getChannelData?.(0) || [];
                    let peak = 0;
                    for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
                    if ((this.buffer?.length || 0) > 1) {
                        playedBuffers.push({
                            length: this.buffer.length,
                            sampleRate: this.buffer.sampleRate,
                            duration: this.buffer.duration,
                            peak,
                            rate: this.playbackRate.value,
                            connected: this.connectedTo === destRef,
                            when,
                            offset,
                            durationArg: duration,
                        });
                        activeNodes.push(this);
                    }
                    onStart?.(this, { when, offset, duration, peak });
                    if (autoEndMs > 0) {
                        setTimeout(() => { if (!this.stopped) this.onended?.(); }, (this.buffer?.length || 0) > 1 ? autoEndMs : 0);
                    }
                },
            };
            return node;
        }
    }

    globalThis.document = {
        hidden: false,
        body: { classList: { contains: () => false } },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
    };
    globalThis.window = {
        AudioContext: FakeAudioContext,
        addEventListener() {},
        removeEventListener() {},
    };
    if (withAudioSession) {
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: { audioSession: fakeAudioSession },
        });
    }

    return {
        events,
        sessionHistory,
        playedBuffers,
        stoppedNodes,
        activeNodes,
        get sessionType() { return sessionType; },
        restore() {
            globalThis.window = prevWindow;
            globalThis.document = prevDocument;
            if (withAudioSession) {
                Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
            }
        },
    };
}

export const TEST_SPRITE_ARCHETYPES = normalizeVoiceArchetypes({
    enabled: true,
    defaultAccent: 'southern English',
    archetypes: [{
        id: 'sprite',
        label: 'Hearth-Sprite',
        nounPattern: '(?:hearth[ -]?)?sprite',
        excludePattern: '\\b(?:human|witch|wizard|not (?:an? )?(?:hearth[ -]?)?sprite)\\b',
        thirdPersonSpeech: true,
        subtypes: [
            { id: 'sprite-young-male', match: { age: ['young'], gender: ['male'] }, accent: 'southern English', age: 'child', register: 'masculine', pitch: 'very high' },
            { id: 'sprite-young-female', match: { age: ['young'], gender: ['female'] }, accent: 'southern English', age: 'child', register: 'feminine', pitch: 'very high' },
            { id: 'sprite-young-neutral', match: { age: ['young'] }, accent: 'southern English', age: 'child', register: 'androgynous', pitch: 'very high' },
            { id: 'sprite-old-male', match: { age: ['old'], gender: ['male'] }, accent: 'southern English', age: 'elderly', register: 'masculine', pitch: 'low' },
            { id: 'sprite-old-female', match: { age: ['old'], gender: ['female'] }, accent: 'southern English', age: 'elderly', register: 'feminine', pitch: 'high' },
            { id: 'sprite-old-neutral', match: { age: ['old'] }, accent: 'southern English', age: 'elderly', register: 'androgynous', pitch: 'mid' },
            { id: 'sprite-adult-male', match: { gender: ['male'] }, accent: 'southern English', age: 'adult', register: 'masculine', pitch: 'high' },
            { id: 'sprite-adult-female', match: { gender: ['female'] }, accent: 'southern English', age: 'adult', register: 'feminine', pitch: 'high' },
            { id: 'sprite-adult-neutral', match: {}, accent: 'southern English', age: 'adult', register: 'androgynous', pitch: 'high' },
        ],
    }],
});

export function archetypeVoice(name, entry, narration = [], previous, rules = TEST_SPRITE_ARCHETYPES) {
    const active = rules?.archetypes ? rules : (rules?.enabled ? TEST_SPRITE_ARCHETYPES : { enabled: false, archetypes: [] });
    const matched = matchArchetypeVoice(name, entry, narration, previous, active);
    return matched ? { ...matched, profile: matched.subtype } : null;
}

export function testArchetypeIntroductions(spans, rules = TEST_SPRITE_ARCHETYPES) {
    const out = new Map();
    for (const [k, info] of archetypeIntroductions(spans, rules?.archetypes ? rules : TEST_SPRITE_ARCHETYPES)) {
        out.set(k, info.role);
    }
    return out;
}

export const SAMPLE_CAMPAIGN = {
    id: 'lantern-guild',
    name: 'Lantern Guild Campaign',
    voicePresets: { allowDefaultPresets: true },
    voicePerformance: {
        cues: {
            P1: { scream: 'yell', whine: 'normal', gasp: 'cry' },
            Hero: { scream: 'yell', pain: 'yell', whine: 'cry', beg: 'cry', sob: 'cry', gasp: 'cry' },
            P2: { scream: 'opening', yell: 'opening', gasp: 'opening', beg: 'opening', cry: 'opening', sob: 'opening', pain: 'normal', whine: 'normal' },
            Elena: { yell: 'opening', scream: 'opening', beg: 'cry', pain: 'cry', gasp: 'cry', sob: 'cry', whine: 'opening' },
        },
        seeds: {
            Hero: { yell: 967, scream: 967 },
            P2: { scream: 1415, sob: 817 },
            Elena: { yell: 817, gasp: 15404 },
        },
        openings: {
            P2: { sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', samples: 49920, transcript: 'Oh, sir! You came back!' },
            Elena: { sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', samples: 43440, transcript: "Oh, darling, you didn't!" },
        },
        alarms: {
            Elena: {
                baseSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                screamSha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
                startSamples: 43440,
                endSamples: 71520,
                appendTranscript: ' No!',
            },
        },
        reactionLines: {
            Hero: { scream: { text: 'Aaaaah!', seed: 967 } },
        },
    },
    voiceArchetypes: {
        enabled: true,
        defaultAccent: 'southern English',
        archetypes: [{
            id: 'hearth-sprite',
            label: 'Hearth Sprite',
            nounPattern: '(?:hearth[ -]?)?sprite\\b(?!["\'’]s\\b|-like\\b)',
            excludePattern: '\\b(?:human|not (?:an? )?(?:hearth[ -]?)?sprite)\\b',
            thirdPersonSpeech: true,
            known: {
                pipkin: 'adult male eager',
                bramble: 'young male eager',
                eldern: 'elderly male bitter',
                tamsin: 'adult female northern',
                wren: 'elderly female frail',
            },
            subtypes: [
                {
                    id: 'sprite-ancient-bitter',
                    match: { age: ['old'], gender: ['male', 'neutral'], cuePattern: '\\b(?:bitter|grumpy|resentful|ancient|eldern)\\b' },
                    accent: 'southern English', age: 'elderly', register: 'masculine', pitch: 'very low', texture: 'gravelly', pace: 'slow', tone: 'wry',
                    anchor: 'sprite-old-male', anchorBlend: 0.60,
                    instruct: 'British English with a gnarled southern English accent. An ancient bitter sprite voice.',
                    auditionText: 'Cold stone stairs in the dark again.',
                    vtlShift: [0.95, 0.99], dramaticPreset: 'Hero',
                },
                {
                    id: 'sprite-elder-warm',
                    match: { age: ['old'], gender: ['male', 'neutral'] },
                    accent: 'southern English', age: 'elderly', register: 'masculine', pitch: 'mid', texture: 'clear', pace: 'measured', tone: 'gentle',
                    anchor: 'sprite-old-male', anchorBlend: 0.75,
                    instruct: 'British English with a gentle southern English accent. A warm-hearted elderly sprite voice.',
                    auditionText: 'Come sit by the hearth, traveler.',
                    vtlShift: [1.01, 1.04], dramaticPreset: 'P1',
                },
                {
                    id: 'sprite-elder-frail-female',
                    match: { age: ['old'], gender: ['female'] },
                    accent: 'southern English', age: 'elderly', register: 'feminine', pitch: 'high', texture: 'cracked', pace: 'slow', tone: 'gentle',
                    anchor: 'sprite-old-female', anchorBlend: 0.60,
                    instruct: 'British English with a southern English accent. A frail elderly feminine sprite voice.',
                    auditionText: 'My hands are not as steady as they were.',
                    vtlShift: [1.01, 1.05], dramaticPreset: 'P2',
                },
                {
                    id: 'sprite-young',
                    match: { age: ['young'] },
                    accent: 'southern English', age: 'child', register: 'androgynous', pitch: 'very high', texture: 'reedy', pace: 'conversational', tone: 'lively',
                    anchor: 'sprite-young-neutral', anchorBlend: 0.60,
                    instruct: 'British English with a southern English accent. A bright young sprite voice.',
                    auditionText: 'Look what I found behind the hearth!',
                    vtlShift: [1.01, 1.05], dramaticPreset: 'P2',
                },
                {
                    id: 'sprite-female-northern',
                    match: { gender: ['female'], cuePattern: '\\b(?:northern|yorkshire|kitchen|tamsin)\\b' },
                    accent: 'northern English', age: 'adult', register: 'feminine', pitch: 'high', texture: 'reedy', pace: 'conversational', tone: 'lively',
                    anchor: 'sprite-adult-female', anchorBlend: 0.75,
                    instruct: 'British English with a broad northern English Yorkshire accent. A lively kitchen sprite voice.',
                    auditionText: 'Nothing lifts the spirits like a warm pie.',
                    vtlShift: [1.01, 1.05], dramaticPreset: 'P2',
                },
                {
                    id: 'sprite-adult',
                    match: {},
                    accent: 'southern English', age: 'adult', register: 'masculine', pitch: 'high', texture: 'reedy', pace: 'conversational', tone: 'earnest',
                    anchor: 'sprite-adult-male', anchorBlend: 0.75,
                    instruct: 'British English with a southern English accent. An earnest adult sprite voice.',
                    auditionText: 'Please be careful down in the dark!',
                    vtlShift: [1.01, 1.05], dramaticPreset: 'P1',
                },
            ],
        }],
    },
    voiceTone: {
        presetRoles: { Elena: 'Elena', P1: 'Pipkin', P2: 'Bramble' },
        directors: {
            Elena: {
                extraTones: ['playful', 'flirty'],
                instructions: 'You are a voice director. The speaker is Elena. Answer with one word.',
            },
        },
    },
    painter: {
        lorasFile: 'loras.json',
        subjectNoun: 'hearth-sprite',
        detailTriggers: [
            { pattern: '\\bears?\\s+perked\\s+up\\b', hint: 'with big ears perked up' },
            { pattern: '\\bears?\\s+droop(?:ing)?\\b', hint: 'with big ears drooping down' },
        ],
        promptRewrites: [
            {
                pattern: '\\bin an? ((?:(?:dirty|stained|old|tattered),?\\s+){0,4})work[ -]?smock\\b(?!\\s+(?:tunic|worn|as\\b|that\\b))',
                contextPattern: 'sprite|sprites|pipkin',
                replacement: 'wearing {article} {1}work smock as a sleeveless tunic',
            },
        ],
        poseStates: [
            {
                id: 'up',
                trigger: 'with big ears perked up',
                refLineSingle: 'His big ears perk upright.',
                refLinePlural: 'Their big ears perk upright.',
                editPrompt: 'Lift {who} ears higher.',
                editRepeats: 1,
            },
            {
                id: 'down',
                trigger: 'with big ears drooping down',
                altRefKey: 'ref_scared',
                refLineSingle: 'His big ears droop downward.',
                refLinePlural: 'Their big ears droop downward.',
                editPrompt: 'Make {who} ears droop.',
                editRepeats: 2,
            },
        ],
        humanPattern: '\\b(?:m[ae]n|wom[ae]n|human|guildmaster|warden)\\b',
        othersPattern: '\\b(?:m[ae]n|wom[ae]n|human|guildmaster|warden)\\b',
    },
};

/** Sends a raw HTTP/1.1 request to loopback `port` (allowing custom Host / Origin / Sec-Fetch-Site headers). */
export function rawHttpReq(port, method, reqPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const isObj = body !== null && body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body);
        const payload = isObj ? JSON.stringify(body) : body;
        const hdrs = isObj
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers }
            : headers;
        const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: hdrs }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (payload !== null && payload !== undefined) req.write(payload);
        req.end();
    });
}

/**
 * Boots an ephemeral Depart server backed by a fresh temp directory and registers automatic teardown on `t.after`.
 * Accepts `prefix` and `makeOptions(tmp)` (or plain `createDepartServer` options).
 */
export async function startTestServer(t, opts = {}) {
    const { prefix = 'dep-test-', makeOptions = null, ...serverOpts } = opts;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const resolved = makeOptions ? await makeOptions(tmp) : serverOpts;
    const srv = await createDepartServer({
        port: 0,
        dataRoot: tmp,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        ...resolved,
    });
    const port = await srv.listen();
    t.after(() => srv.close());
    const base = `http://127.0.0.1:${port}`;
    const post = (p, body = {}, headers = {}) => fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    const postJson = async (p, body = {}, headers = {}) => {
        const res = await post(p, body, headers);
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
        return { res, status: res.status, headers: res.headers, text, data };
    };
    const rawReq = (method, p, headers = {}, body = null) => rawHttpReq(port, method, p, headers, body);
    return { srv, port, base, tmp, post, postJson, rawReq };
}

/** Builds a 200 Response streaming one Uint8Array or UTF-8 string chunk (for SSE / Relay unit tests). */
export function makeSseResponse(payload, headers = {}) {
    const bytes = payload instanceof Uint8Array ? payload : new TextEncoder().encode(String(payload ?? ''));
    return new Response(new ReadableStream({
        start(controller) {
            if (bytes.byteLength) controller.enqueue(bytes);
            controller.close();
        },
    }), { status: 200, headers });
}

/** Map-backed `Storage` mock implementing the full Web Storage interface. */
export function makeMemoryStorage(initial = []) {
    const map = new Map(initial);
    return {
        map,
        get length() { return map.size; },
        key: (i) => [...map.keys()][i] ?? null,
        getItem: (k) => map.get(k) ?? null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

/** Temporarily overrides properties on `globalThis` and restores their exact prior state on exit. */
export async function withMockGlobals(overrides, fn) {
    const saved = new Map();
    for (const key of Object.keys(overrides)) {
        saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        const val = overrides[key];
        if (val === undefined) delete globalThis[key];
        else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: val });
    }
    try {
        return await fn();
    } finally {
        for (const [key, desc] of saved) {
            if (desc === undefined) delete globalThis[key];
            else Object.defineProperty(globalThis, key, desc);
        }
    }
}

/** Lightweight mock DOM element supporting classList, attributes, listeners, click(), and dispatch(). */
export function makeMockEl(tag = 'div') {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
        tagName: tag.toUpperCase(),
        hidden: false,
        disabled: false,
        value: '',
        textContent: '',
        innerHTML: '',
        scrollTop: 0,
        scrollLeft: 0,
        scrollWidth: 320,
        clientWidth: 320,
        offsetWidth: 0,
        dataset: {},
        style: { setProperty() {}, removeProperty() {} },
        classList: {
            add: (...c) => c.forEach(x => classes.add(x)),
            remove: (...c) => c.forEach(x => classes.delete(x)),
            toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
            contains: (c) => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
        addEventListener: (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
        removeEventListener: (ev, fn) => {
            const list = listeners.get(ev);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
        },
        click() { this.dispatch('click'); },
        dispatch(ev, payload = {}) {
            for (const fn of listeners.get(ev) || []) fn({ target: el, preventDefault() {}, stopPropagation() {}, ...payload });
        },
        focus() {},
        blur() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        getBoundingClientRect: () => ({ width: el.textContent ? el.textContent.length * 8 : 0, height: 0 }),
    };
    return el;
}

/** Full element map required by `createComposer({ els })`. */
export function makeComposerEls() {
    return {
        eventOffer: makeMockEl(), btnEventOfferOpen: makeMockEl('button'), btnEventOfferDismiss: makeMockEl('button'),
        restingBar: makeMockEl(), composer: makeMockEl(), btnTakeTurn: makeMockEl('button'),
        btnContinue: makeMockEl('button'), retryGroup: makeMockEl(), btnRetry: makeMockEl('button'),
        btnRetryMore: makeMockEl('button'), retryPopover: makeMockEl(), btnRetryVersions: makeMockEl('button'),
        btnStop: makeMockEl('button'), draftDot: makeMockEl('span'), composerMirror: makeMockEl(),
        composerLead: makeMockEl('span'), composerMirrorText: makeMockEl('span'), composerTrail: makeMockEl('span'),
        composerFooter: makeMockEl(), modeTrigger: makeMockEl('button'), modeTriggerLabel: makeMockEl('span'),
        toneToken: makeMockEl('button'), toneTokenLabel: makeMockEl('span'), vibeToken: makeMockEl('button'),
        vibeTokenLabel: makeMockEl('span'), btnCueExact: makeMockEl('button'), btnSeeNsfw: makeMockEl('button'),
        btnCloseComposer: makeMockEl('button'), composerStrip: makeMockEl(), btnStripBack: makeMockEl('button'),
        stripBody: makeMockEl(), ideasTray: makeMockEl(), inputWrap: makeMockEl(), input: makeMockEl('textarea'), btnSend: makeMockEl('button'),
    };
}

/** Shared default `ctx` + progress element scaffolding for `createTurnRunner`. */
export function makeTurnRunnerOptions(ctxOverrides = {}) {
    const readProgressEl = { hidden: true };
    const readProgressLabelEl = { textContent: '' };
    const readProgressTimeEl = { textContent: '' };
    return {
        ctx: {
            toast() {},
            renderAll() {},
            renderHeader() {},
            async persistCurrentStory() {},
            async flushPersist() {},
            getActiveBookContext: () => ({ extraBooks: [], characterBooks: [], wiSettings: {} }),
            lastNonSystemText: () => '',
            async refreshNameBreakers() {},
            onReloadCurrentStory: () => {},
            renderer: { render() {}, isNearBottom: () => true, scrollToBottom() {}, updateLiveText() {}, finishLiveReveal: async () => {}, stopLiveReveal() {} },
            composer: { setText() {}, clearInput() {} },
            painter: { isPainting: false },
            voices: { mode: 'off', stop() {}, bindTurn() {}, autoMode: () => 'off', onTurnReceived() {}, currentOwner: () => null, onStorySaved() {} },
            continuity: { runAutoMemory: async () => 0, memorizedThrough: () => -1 },
            tools: { render() {} },
            turnWork: { cancel() {}, schedule() {} },
            continueBuf: { cancel() {}, bind() {}, take: () => '', consume: () => null, completed() {}, prepare: async () => {} },
            ...ctxOverrides,
        },
        readProgressEl,
        readProgressLabelEl,
        readProgressTimeEl,
    };
}

/** Lightweight standalone scheduler for unit tests instantiating createFrontDoor directly without createEngine. */
export function createStandaloneScheduler(T) {
    const door = { holding: false, active: 0, cache: new Map(), listening: false };
    let busy = false;
    const q = [];
    const acquireActive = () => { door.active++; };
    const releaseActive = () => { if (door.active > 0) door.active--; };
    const releaseSlot = () => {
        releaseActive();
        while (q.length) {
            const next = q.shift();
            if (!next.settled) {
                next.settled = true;
                acquireActive();
                next.resolve({ status: 'admitted', release: releaseSlot });
                return;
            }
        }
        busy = false;
    };
    return {
        door,
        acquireActive,
        releaseActive,
        hasSlotHolder: () => busy,
        hasForegroundWaiters: () => q.some(w => !w.settled),
        waitingCount: () => q.filter(w => !w.settled).length,
        waitUntilNotHolding: async () => !door.holding,
        acquireSlot({ signal = null, onQueued = null } = {}) {
            if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
            if (!busy && !door.holding && door.active === 0) {
                busy = true;
                acquireActive();
                return Promise.resolve({ status: 'admitted', release: releaseSlot });
            }
            try { onQueued?.(); } catch { /* ignore */ }
            return new Promise((resolve) => {
                const entry = { settled: false, resolve };
                const onAbort = () => {
                    if (entry.settled) return;
                    entry.settled = true;
                    resolve({ status: 'aborted' });
                };
                const timer = setTimeout(() => {
                    if (entry.settled) return;
                    entry.settled = true;
                    signal?.removeEventListener('abort', onAbort);
                    resolve({ status: 'timeout' });
                }, Math.max(1000, Number(T?.holdMax) || 600000));
                timer.unref?.();
                entry.resolve = (val) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(val); };
                signal?.addEventListener('abort', onAbort, { once: true });
                q.push(entry);
            });
        },
        kick: () => {},
        close: () => { for (const w of q.splice(0)) w.settled = true; busy = false; door.holding = false; },
    };
}

/** Shared default `ctx` + `storyListEl` scaffolding for `createSessionFlow`. */
export function makeSessionFlowOptions(ctxOverrides = {}) {
    return {
        ctx: {
            toast() {},
            openModal() {},
            applyAppearance() {},
            renderAll() {},
            renderHeader() {},
            cleanupTransientStudios() {},
            async persistCurrentStory() {},
            async flushPersist() {},
            saveLastOpenedStory() {},
            lastNonSystemText: () => '',
            async refreshNameBreakers() {},
            renderer: { scrollToBottom() {}, updateLiveText() {}, finishLiveReveal() {} },
            composer: { clearInput() {} },
            voices: { warmOnReturn() {} },
            painter: { isPainting: false },
            tools: { render() {} },
            turnRunner: { beginProgress() {}, endProgress() {}, stopGeneration: async () => {} },
            onReloadCurrentStory: async () => {},
            ...ctxOverrides,
        },
        storyListEl: { innerHTML: '' },
    };
}
