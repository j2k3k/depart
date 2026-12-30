/**
 * Comprehensive Audio & Voice Tuning test suite:
 *  1. Anti-malware WAV reconstruction & red-team payload/OOM/chunk/silence/duration/worker.py checks
 *  2. Mobile PWA pure-JS Butterworth LPF + 24 kHz mono resampler round-trip
 *  3. Multi-tenant My Voices library, player-default, Try fail-closed 403, cross-scope ticket guard, quotas, keptVoiceFiles & upload rate limiting
 *  4. Dual-engine MLX (tiered similarity, x-vector upload, whisper target_peak, v4 recipes) & OpenAI-TTS/Kokoro (catalog, blends, 422 retry, cast hash-pool)
 *  5. Zero-Apple everyday expressive delivery triggers, continuing whisper, non-fragmenting chunks, and end-to-end Layer B delivery take routing
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';

import {
    validateWav,
    normalizeAudioTo24kWav,
    reconstructUploadedWav,
    MAX_DELIVERY_TAKE_BYTES,
} from '../server/relay/voice/presets.mjs';
import {
    listLibrary,
    saveLibraryEntry,
    readLibraryEntry,
    deleteLibraryEntry,
    readPlayerDefault,
    savePlayerDefault,
    MAX_LIBRARY_ITEMS,
} from '../server/relay/voice/library.mjs';
import { keptVoiceFiles } from '../server/relay/voice/session.mjs';
import {
    resolveNarratorVoice,
    isArchetypeRecipe,
    newRecipe,
    restoreRecipe,
    voiceFields,
    synthesisRequest,
    applyAutoVarietyTraits,
} from '../server/relay/voice/design.mjs';
import {
    createSpeechWorker,
    validateOpenAiVoiceExpr,
    chooseOpenAiVoice,
} from '../server/relay/voice/worker.mjs';
import {
    splitSpeech,
    applyMoodDeliveries,
    speechChunks,
    cardDesignRequest,
} from '../server/relay/voice/script.mjs';
import { continuingDelivery } from '../server/relay/voice/apple.mjs';
import { createVoiceRelay } from '../server/relay/voice/index.mjs';
import { createMemoryStore } from '../server/relay/memory.mjs';
import { isUnsafeRegexPattern } from '../shared/lib/text.js';
import { normalizeWorldRules } from '../shared/lib/world-rules.js';
import { NARRATOR_PRESETS_BY_ID } from '../shared/lib/voice-traits.js';
import { encodeCanonicalWav24k, canRecordMic, openVoiceUploadModal } from '../web/js/voice-upload.js';
import { createUiDialogs } from '../web/js/modals.js';
import { renderStoryStep } from '../web/js/help-views.js';
import { createPainterController } from '../web/js/painter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PY = path.resolve(__dirname, '..', 'server', 'relay', 'voice', 'worker.py');

/** Build a canonical 44-byte 24 kHz mono PCM16 WAV with a pure sine wave. */
function makeSineWav({ seconds = 3.0, rate = 24000, channels = 1, amplitude = 0.4, freq = 330 } = {}) {
    const frames = Math.round(seconds * rate);
    const dataLen = frames * channels * 2;
    const buf = Buffer.alloc(44 + dataLen);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataLen, 4);
    buf.write('WAVEfmt ', 8, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(rate, 24);
    buf.writeUInt32LE(rate * channels * 2, 28);
    buf.writeUInt16LE(channels * 2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataLen, 40);
    for (let i = 0; i < frames; i++) {
        const s = Math.round(Math.sin(2 * Math.PI * freq * (i / rate)) * amplitude * 32767);
        for (let ch = 0; ch < channels; ch++) {
            buf.writeInt16LE(s, 44 + (i * channels + ch) * 2);
        }
    }
    return buf;
}

/** Build a WAV with extra LIST/INFO metadata chunk + trailing polyglot bytes. */
function makePolyglotWav({ seconds = 3.0, extraChunkTag = 'LIST', extraPayload = '<script>alert(1)</script>', trailing = '<html><body>pwn</body></html>' } = {}) {
    const clean = makeSineWav({ seconds, amplitude: 0.25 });
    const fmtBody = clean.subarray(12, 36);
    const dataChunk = clean.subarray(36);
    const payloadBuf = Buffer.from(extraPayload, 'utf8');
    const pad = payloadBuf.length % 2;
    const extraChunk = Buffer.alloc(8 + payloadBuf.length + pad);
    extraChunk.write(extraChunkTag, 0, 'ascii');
    extraChunk.writeUInt32LE(payloadBuf.length, 4);
    payloadBuf.copy(extraChunk, 8);
    const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmtBody, extraChunk, dataChunk]);
    const header = Buffer.alloc(8);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(body.length, 4);
    return Buffer.concat([header, body, Buffer.from(trailing, 'utf8')]);
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function measurePeak(canonicalWav) {
    let peak = 0;
    for (let i = 44; i + 1 < canonicalWav.length; i += 2) {
        const v = Math.abs(canonicalWav.readInt16LE(i)) / 32768;
        if (v > peak) peak = v;
    }
    return peak;
}

function setupUserDirs(root, { cardExtras = {}, worldRules = null } = {}) {
    const dirs = {
        root,
        chats: path.join(root, 'chats'),
        worlds: path.join(root, 'worlds'),
    };
    const integrity = '22222222-3333-4444-8555-666666666666';
    fs.mkdirSync(path.join(dirs.chats, 'Narrator'), { recursive: true });
    fs.mkdirSync(dirs.worlds, { recursive: true });
    const meta = {
        integrity,
        book: 'Chat Book 1',
        depart: worldRules ? { worldRules } : {},
    };
    fs.writeFileSync(path.join(dirs.chats, 'Narrator', 'story.jsonl'), JSON.stringify({
        user_name: 'Hero',
        character_name: 'Narrator',
        chat_metadata: meta,
    }) + '\n' + JSON.stringify({
        is_user: false,
        is_system: false,
        mes: 'Elena leaned in and whispered softly. "Keep your voice down."',
    }) + '\n');
    fs.writeFileSync(path.join(dirs.worlds, 'Chat Book 1.json'), JSON.stringify({
        entries: {
            0: {
                uid: 0,
                comment: 'Elena',
                depart_type: 'character',
                key: ['Elena'],
                content: 'Warm merchant.',
                ...cardExtras,
            },
        },
    }));
    return { dirs, integrity };
}

test('Anti-malware WAV hardening: polyglot stripping, normalization, OOM/chunk bombs, silence/duration & worker.py 13-field validation', () => {
    // 1. Non-WAV polyglots must be rejected outright (no raw PCM fallback)
    for (const bad of [
        Buffer.from('<html><script>alert(1)</script></html>'),
        Buffer.from('PK\x03\x04fakezippayload'.repeat(400)),
        Buffer.from('\x7fELF\x02\x01\x01\x00'.repeat(800)),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(6000).fill(1)]),
    ]) {
        assert.throws(() => reconstructUploadedWav(bad));
        assert.throws(() => normalizeAudioTo24kWav(bad));
    }

    // 2. Polyglot WAV with embedded LIST <script> + trailing <html> is reconstructed from Float32 PCM only
    const poly = makePolyglotWav({ seconds: 3.0 });
    assert.ok(poly.includes(Buffer.from('<script>')));
    assert.ok(poly.includes(Buffer.from('<html>')));
    const clean = reconstructUploadedWav(poly, { maxSec: 15 });
    validateWav(clean.wav);
    assert.equal(clean.wav.includes(Buffer.from('<script>')), false, 'LIST chunk script must never survive');
    assert.equal(clean.wav.includes(Buffer.from('<html>')), false, 'trailing HTML must never survive');
    assert.equal(clean.wav.includes(Buffer.from('LIST')), false, 'LIST metadata chunk must be stripped');
    assert.equal(clean.wav.toString('ascii', 36, 40), 'data', 'output must have exact 44-byte canonical header');
    assert.ok(Math.abs(clean.durationSec - 3.0) < 0.01);
    const peak = measurePeak(clean.wav);
    assert.ok(peak >= 0.84 && peak <= 0.90, `peak must be normalized to ~0.87 (got ${peak}), destroying bit-exact payloads`);

    // 3. OOM sample-rate bomb (1 Hz / 999999 Hz), uint32 overflow, >64 chunks, duplicate fmt/data, NaN Float32
    const srBomb = makeSineWav({ seconds: 3.0 });
    srBomb.writeUInt32LE(1, 24);
    assert.throws(() => reconstructUploadedWav(srBomb));
    assert.throws(() => normalizeAudioTo24kWav(srBomb));

    const highSr = makeSineWav({ seconds: 3.0 });
    highSr.writeUInt32LE(999999, 24);
    assert.throws(() => reconstructUploadedWav(highSr));

    const overflow = makeSineWav({ seconds: 3.0 });
    overflow.writeUInt32LE(0xffffffff, 4);
    assert.throws(() => reconstructUploadedWav(overflow));

    // >64 JUNK chunks flood
    const base = makeSineWav({ seconds: 2.5 });
    const chunks = [];
    for (let i = 0; i < 66; i++) {
        const c = Buffer.alloc(10);
        c.write('JUNK', 0, 'ascii');
        c.writeUInt32LE(2, 4);
        chunks.push(c);
    }
    const floodBody = Buffer.concat([Buffer.from('WAVE', 'ascii'), base.subarray(12, 36), ...chunks, base.subarray(36)]);
    const floodHdr = Buffer.alloc(8);
    floodHdr.write('RIFF', 0, 'ascii');
    floodHdr.writeUInt32LE(floodBody.length, 4);
    assert.throws(() => reconstructUploadedWav(Buffer.concat([floodHdr, floodBody])));

    // Duplicate fmt chunk
    const dupFmtBody = Buffer.concat([Buffer.from('WAVE', 'ascii'), base.subarray(12, 36), base.subarray(12, 36), base.subarray(36)]);
    const dupFmtHdr = Buffer.alloc(8);
    dupFmtHdr.write('RIFF', 0, 'ascii');
    dupFmtHdr.writeUInt32LE(dupFmtBody.length, 4);
    assert.throws(() => reconstructUploadedWav(Buffer.concat([dupFmtHdr, dupFmtBody])));

    // Float32 WAV containing NaN
    const nanData = Buffer.alloc(24000 * 2 * 4);
    for (let i = 0; i < 48000; i++) nanData.writeFloatLE(i === 100 ? Number.NaN : Math.sin(i * 0.1) * 0.5, i * 4);
    const nanWav = Buffer.alloc(44 + nanData.length);
    nanWav.write('RIFF', 0, 'ascii');
    nanWav.writeUInt32LE(36 + nanData.length, 4);
    nanWav.write('WAVEfmt ', 8, 'ascii');
    nanWav.writeUInt32LE(16, 16);
    nanWav.writeUInt16LE(3, 20);
    nanWav.writeUInt16LE(1, 22);
    nanWav.writeUInt32LE(24000, 24);
    nanWav.writeUInt32LE(96000, 28);
    nanWav.writeUInt16LE(4, 32);
    nanWav.writeUInt16LE(32, 34);
    nanWav.write('data', 36, 'ascii');
    nanWav.writeUInt32LE(nanData.length, 40);
    nanData.copy(nanWav, 44);
    assert.throws(() => reconstructUploadedWav(nanWav), 'NaN Float32 PCM must be rejected');

    // 4. Duration & silence checks (including DC-only offset)
    assert.throws(() => reconstructUploadedWav(makeSineWav({ seconds: 1.5 })), (e) => e.code === 'voice_upload_duration');
    assert.throws(() => reconstructUploadedWav(makeSineWav({ seconds: 16.0 }), { maxSec: 15 }), (e) => e.code === 'voice_upload_duration');
    assert.throws(() => reconstructUploadedWav(makeSineWav({ seconds: 11.0 }), { maxSec: 10, maxBytes: MAX_DELIVERY_TAKE_BYTES }), (e) => e.code === 'voice_upload_duration');
    assert.throws(() => reconstructUploadedWav(makeSineWav({ seconds: 3.0, amplitude: 0 })), (e) => e.code === 'voice_upload_silent');
    const dcWav = makeSineWav({ seconds: 3.0, amplitude: 0 });
    for (let i = 44; i + 1 < dcWav.length; i += 2) dcWav.writeInt16LE(16000, i);
    assert.throws(() => reconstructUploadedWav(dcWav), (e) => e.code === 'voice_upload_silent');

    // 5. Pure-Python worker.py 13-field canonical WAV parser validation (payloads via stdin to avoid ARG_MAX)
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const pyPayload = JSON.stringify({
        good: clean.wav.toString('base64'),
        poly: poly.toString('base64'),
        stereo: makeSineWav({ seconds: 2.5, channels: 2 }).toString('base64'),
        rate44: makeSineWav({ seconds: 2.5, rate: 44100 }).toString('base64'),
        trailing: Buffer.concat([clean.wav, Buffer.from('JUNK')]).toString('base64'),
        not_wav: 'PGh0bWw+',
    });
    const pyRes = JSON.parse(execFileSync(py, ['-B', '-c', `
import array, importlib.util, json, math, sys, types
data = json.loads(sys.stdin.read())
class Arr(list):
    def astype(self, dt): return Arr(float(v) for v in self)
    def __truediv__(self, o): return Arr(v / o for v in self)
    def all(self): return all(self)
def _frombuffer(buf, dtype=None, offset=0):
    a = array.array("h"); a.frombytes(bytes(buf[offset:])); return Arr(a)
fake_np = types.SimpleNamespace(
    float32=float, int16=int, frombuffer=_frombuffer,
    array=lambda x, **k: Arr(x),
    isfinite=lambda x: Arr(math.isfinite(v) for v in x),
)
sys.modules["numpy"] = fake_np
sys.modules["mlx"] = types.SimpleNamespace(core=types.SimpleNamespace(float32="f32", array=lambda x: x))
sys.modules["mlx.core"] = sys.modules["mlx"].core
sys.modules["soundfile"] = types.SimpleNamespace(read=lambda *a, **k: None, write=lambda *a, **k: None)
sys.modules["mlx_audio"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts.utils"] = types.SimpleNamespace(load_model=lambda p: None)
sys.modules["mlx_audio.tts.models"] = types.SimpleNamespace(qwen3_tts=types.SimpleNamespace())
sys.modules["transformers"] = types.SimpleNamespace(AutoTokenizer=object)
spec = importlib.util.spec_from_file_location("vw_sec", ${JSON.stringify(WORKER_PY)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
out = {"good_len": len(mod.recording(data["good"]))}
for k in ("poly", "stereo", "rate44", "trailing", "not_wav"):
    try:
        mod.recording(data[k])
        out[k] = "ACCEPTED"
    except Exception:
        out[k] = "REJECTED"
print(json.dumps(out), file=mod.pipe)
`], { encoding: 'utf8', input: pyPayload }).trim());
    assert.equal(pyRes.good_len, 72000);
    assert.equal(pyRes.poly, 'REJECTED');
    assert.equal(pyRes.stereo, 'REJECTED');
    assert.equal(pyRes.rate44, 'REJECTED');
    assert.equal(pyRes.trailing, 'REJECTED');
    assert.equal(pyRes.not_wav, 'REJECTED');
});

test('Mobile PWA pure-JS 24 kHz mono resampler & Butterworth LPF round-trips cleanly through server reconstructUploadedWav', () => {
    const srcRate = 48000;
    const mono48k = new Float32Array(srcRate * 4);
    for (let i = 0; i < mono48k.length; i++) {
        mono48k[i] = Math.sin(2 * Math.PI * 440 * (i / srcRate)) * 0.45;
    }
    const clientEncoded = encodeCanonicalWav24k(mono48k, srcRate, { startSec: 0.5, durationSec: 3.0 });
    assert.equal(clientEncoded.wav.length, 44 + 24000 * 3 * 2);
    assert.ok(Math.abs(clientEncoded.durationSec - 3.0) < 0.01);

    const serverOut = reconstructUploadedWav(Buffer.from(clientEncoded.wav));
    validateWav(serverOut.wav);
    assert.equal(serverOut.wav.length, 44 + 24000 * 3 * 2);
    assert.ok(Math.abs(serverOut.durationSec - 3.0) < 0.01);

    assert.throws(() => encodeCanonicalWav24k(new Float32Array(srcRate * 3), srcRate), /too quiet/i);
    assert.throws(() => encodeCanonicalWav24k(mono48k, srcRate, { startSec: 0, durationSec: 1.0 }), /at least 2/i);

    const prevWin = globalThis.window;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevMr = globalThis.MediaRecorder;
    try {
        globalThis.window = { isSecureContext: false };
        Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia: () => {} } }, configurable: true });
        globalThis.MediaRecorder = function () {};
        assert.equal(canRecordMic(), false, 'plain HTTP must disable mic capture');
        globalThis.window = { isSecureContext: true };
        assert.equal(canRecordMic(), true, 'HTTPS + getUserMedia + MediaRecorder enables mic capture');
        delete globalThis.MediaRecorder;
        assert.equal(canRecordMic(), false);
    } finally {
        if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
        if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc); else delete globalThis.navigator;
        if (prevMr === undefined) delete globalThis.MediaRecorder; else globalThis.MediaRecorder = prevMr;
    }
});

test('Multi-tenant My Voices library, player-default, Try fail-closed 403, cross-scope ticket guard, quotas, keptVoiceFiles & upload rate limiting', async () => {
    const tmpRoot = makeTempDir('depart-aud-lib-');
    try {
        const alice = setupUserDirs(path.join(tmpRoot, 'alice'));
        const bob = setupUserDirs(path.join(tmpRoot, 'bob'));

        // 1. Direct library quota (24 items max), opaque hex filenames, 0600 perms, & strict tenant isolation
        const sampleWav = makeSineWav({ seconds: 2.5 });
        const baseRec = newRecipe(voiceFields({ accent: 'neutral' }));
        const savedOne = saveLibraryEntry(alice.dirs.root, { name: '../../../evil.wav', recipe: baseRec, audio: sampleWav });
        assert.match(savedOne.id, /^[a-f0-9]{32}$/, 'library ID must be opaque 32-hex');
        const savedWavPath = path.join(alice.dirs.root, 'depart-voices', 'library', `${savedOne.id}.wav`);
        assert.equal(fs.existsSync(savedWavPath), true);
        if (process.platform !== 'win32') {
            const mode = fs.statSync(savedWavPath).mode & 0o777;
            assert.equal(mode, 0o600, 'saved voice WAV must have 0600 permissions');
        }
        assert.equal(listLibrary(bob.dirs.root).length, 0, 'Bob must see zero of Alice library items');
        assert.equal(readLibraryEntry(bob.dirs.root, savedOne.id), null);

        savePlayerDefault(alice.dirs.root, { recipe: newRecipe(voiceFields({ accent: 'Irish', tone: 'warm' })), audio: sampleWav, transcript: 'Ready.' });
        assert.ok(readPlayerDefault(alice.dirs.root));
        assert.equal(readPlayerDefault(bob.dirs.root), null);

        const extraIds = [];
        for (let i = 1; i < MAX_LIBRARY_ITEMS; i++) {
            extraIds.push(saveLibraryEntry(alice.dirs.root, { name: `Voice ${i}`, recipe: baseRec, audio: sampleWav }).id);
        }
        assert.equal(listLibrary(alice.dirs.root).length, MAX_LIBRARY_ITEMS);
        assert.throws(() => saveLibraryEntry(alice.dirs.root, { name: 'Overflow', recipe: baseRec, audio: sampleWav }), /max 24/);
        for (const id of extraIds) deleteLibraryEntry(alice.dirs.root, id);

        // 2. Real Express HTTP integration test with Try fail-closed 403, cross-scope smuggling, keptVoiceFiles & rate limit
        const memory = createMemoryStore();
        const tryStory = memory.create('alice', {
            file: 'Depart Try aud-sec',
            avatar: 'Narrator.png',
            book: 'Chat Book Try aud-sec',
            isolated: true,
        });
        const tryIntegrity = '33333333-4444-4555-8666-777777777777';
        memory.saveChat('alice', tryStory, [
            { chat_metadata: { integrity: tryIntegrity, book: tryStory.book, depart: { tryId: tryStory.id, isolate: true, forkOf: { temporary: true } } } },
            { is_user: false, is_system: false, mes: 'The lantern flickered.' },
        ]);
        memory.putBook('alice', tryStory, tryStory.book, {
            entries: { 0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Warm merchant.' } },
        });

        const fakeWorker = {
            available: () => true,
            idleForPreview: () => true,
            engineInfo: async () => ({ kind: 'mlx', model: 'qwen3-tts', voices: [], supportsBlend: false, defaultVoice: '' }),
            render: async () => makeSineWav({ seconds: 2.5 }),
            pause: () => {},
            close: () => {},
        };

        const voices = createVoiceRelay({
            memory,
            userKey: (req) => req.headers['x-test-user'] || 'alice',
            worker: fakeWorker,
            catalog: () => [],
            infer: async () => null,
            cast: async () => null,
            classify: () => {},
        });

        const app = express();
        app.use((req, _res, next) => {
            const u = req.headers['x-test-user'] || 'alice';
            req.user = { directories: u === 'bob' ? bob.dirs : alice.dirs, profile: { handle: u } };
            next();
        });
        app.post('/api/relay/voices/upload', express.json({ limit: '1600kb', inflate: false }), voices.handleUpload);
        app.post('/api/relay/voices', express.json({ limit: '256kb', inflate: false }), voices.handle);

        const server = http.createServer(app);
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const { port } = server.address();
        const post = async (endpoint, body, { user = 'alice', tryHdr = false } = {}) => {
            const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-test-user': user,
                    ...(tryHdr ? { 'x-depart-try': '1' } : {}),
                },
                body: JSON.stringify(body),
            });
            const data = await res.json().catch(() => ({}));
            return { status: res.status, data };
        };

        try {
            // Upload polyglot HTML -> 400
            const badUp = await post('/api/relay/voices/upload', {
                avatar: 'Narrator.png', file: 'story', integrity: alice.integrity,
                target: { kind: 'narrator', scope: 'story' },
                wavBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
            });
            assert.equal(badUp.status, 400);

            // Upload valid polyglot WAV for Alice's narrator -> staged ticket, script stripped
            const goodUp = await post('/api/relay/voices/upload', {
                avatar: 'Narrator.png', file: 'story', integrity: alice.integrity,
                target: { kind: 'narrator', scope: 'story' },
                wavBase64: makePolyglotWav({ seconds: 2.5 }).toString('base64'),
                transcript: 'Clean clip.',
            });
            assert.equal(goodUp.status, 200);
            assert.ok(goodUp.data.ticket);
            assert.equal(Buffer.from(goodUp.data.wav, 'base64').includes(Buffer.from('<script>')), false);

            // Cross-scope ticket smuggling: ticket staged for narrator cannot attach to player:default
            const smuggle = await post('/api/relay/voices', {
                action: 'attach',
                target: { kind: 'player', scope: 'default' },
                ticket: goodUp.data.ticket,
            });
            assert.ok(smuggle.status >= 400, `cross-scope ticket smuggling must be rejected (got ${smuggle.status})`);

            // Attach valid narrator ticket cleanly on saved story
            const attachNarr = await post('/api/relay/voices', {
                action: 'attach',
                avatar: 'Narrator.png', file: 'story', integrity: alice.integrity,
                target: { kind: 'narrator', scope: 'story' },
                ticket: goodUp.data.ticket,
            });
            assert.equal(attachNarr.status, 200);
            const narrInfo = await post('/api/relay/voices', {
                action: 'info',
                avatar: 'Narrator.png', file: 'story', integrity: alice.integrity,
                target: { kind: 'narrator', scope: 'story' },
            });
            assert.equal(narrInfo.data.attached, true, 'saved @narrator attachment must persist');

            // Bob cannot read or mutate Alice's library items
            const bobList = await post('/api/relay/voices', { action: 'library-list' }, { user: 'bob' });
            assert.equal(bobList.status, 200);
            assert.equal(bobList.data.items.length, 0);
            const bobSteal = await post('/api/relay/voices', { action: 'library-listen', libraryId: savedOne.id }, { user: 'bob' });
            assert.equal(bobSteal.status, 404);

            // Try fail-closed 403 on ALL disk mutations, while allowing read-only library/default reads
            const tryBase = { avatar: 'Narrator.png', file: tryStory.file, tryId: tryStory.id, integrity: tryIntegrity };
            const trySettings = await post('/api/relay/voices', { ...tryBase, action: 'settings' }, { tryHdr: true });
            assert.equal(trySettings.status, 200);
            assert.equal(trySettings.data.playerVoice.source, 'default', 'Try can read user player-default into playback');

            const tryLibList = await post('/api/relay/voices', { ...tryBase, action: 'library-list' }, { tryHdr: true });
            assert.equal(tryLibList.status, 200);
            assert.equal(tryLibList.data.items.length, 1);

            const tryLibLoad = await post('/api/relay/voices', {
                ...tryBase, action: 'library-load', libraryId: savedOne.id, target: { kind: 'narrator', scope: 'story' },
            }, { tryHdr: true });
            assert.equal(tryLibLoad.status, 200, 'Try can load library voice into ephemeral Try RAM');
            const keptTry = keptVoiceFiles(tryStory, alice.dirs.root, { integrity: tryIntegrity });
            assert.equal(keptTry.length, 2, 'keptVoiceFiles must preserve Try metadata + .attached bundle containing @narrator on Save as Fork');

            for (const forbiddenBody of [
                { ...tryBase, action: 'library-save', name: 'Leak', target: { kind: 'narrator' } },
                { ...tryBase, action: 'library-rename', libraryId: savedOne.id, name: 'Hacked' },
                { ...tryBase, action: 'library-delete', libraryId: savedOne.id },
                { ...tryBase, action: 'attach', target: { kind: 'player', scope: 'default' }, ticket: 'abc' },
                { ...tryBase, action: 'attach', target: { kind: 'narrator', scope: 'story' }, ticket: 'abc', alsoSaveLibrary: true },
                { ...tryBase, action: 'detach', target: { kind: 'player', scope: 'default' } },
            ]) {
                const res = await post('/api/relay/voices', forbiddenBody, { tryHdr: true });
                assert.equal(res.status, 403, `Try must fail closed with 403 for ${JSON.stringify(forbiddenBody)}`);
            }

            const tryUpLib = await post('/api/relay/voices/upload', {
                ...tryBase,
                target: { kind: 'library', scope: 'default' },
                wavBase64: sampleWav.toString('base64'),
            }, { tryHdr: true });
            assert.equal(tryUpLib.status, 403, 'Try upload targeting library must fail with 403');

            // Upload rate limiter (10/min per user; Bob has clean counter -> 10 succeed, 11th -> 429)
            const validB64 = sampleWav.toString('base64');
            for (let i = 0; i < 10; i++) {
                const r = await post('/api/relay/voices/upload', {
                    avatar: 'Narrator.png', file: 'story', integrity: bob.integrity,
                    target: { kind: 'narrator', scope: 'story' },
                    wavBase64: validB64,
                }, { user: 'bob' });
                assert.equal(r.status, 200, `upload ${i + 1}/10 should succeed`);
            }
            const eleventh = await post('/api/relay/voices/upload', {
                avatar: 'Narrator.png', file: 'story', integrity: bob.integrity,
                target: { kind: 'narrator', scope: 'story' },
                wavBase64: validB64,
            }, { user: 'bob' });
            assert.equal(eleventh.status, 429, '11th upload within 60s must return 429');
        } finally {
            server.close();
            voices.close?.();
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('Dual-engine unlocks: Classic Literary seed 9125 parity, v4 recipes, MLX whisper/x-vector guard, and OpenAI-TTS/Kokoro catalog/blend/retry', async () => {
    // 1. Classic Literary byte-identical narrator + genre presets + v1/v4 recipe compat + auto-variety
    const classic = resolveNarratorVoice(null);
    assert.equal(classic.isDefault, true);
    assert.equal(classic.narratorPreset, 'classic-literary');
    assert.equal(classic.recipe.seed, 9125);

    const noir = resolveNarratorVoice({ narrator: { enabled: true, presetKey: 'hardboiled-noir' } });
    assert.equal(noir.narratorPreset, 'hardboiled-noir');
    assert.equal(noir.recipe.seed, NARRATOR_PRESETS_BY_ID['hardboiled-noir'].seed);
    assert.match(noir.request.instruct, /noir|gravelly/i);

    const seedV1 = newRecipe(voiceFields({ accent: 'Scottish', age: 'elderly', register: 'masculine', pitch: 'low', texture: 'raspy', pace: 'measured', tone: 'stern' }));
    const legacyV1 = restoreRecipe({ ...seedV1, version: 1 });
    assert.equal(legacyV1.accent, 'Scottish');
    assert.equal(legacyV1.age, 'elderly');

    const builtV4 = newRecipe({
        ...voiceFields({
            accent: 'Japanese', age: 'young adult', register: 'feminine',
            pitch: 'high', texture: 'silky', pace: 'quick', tone: 'playful',
        }),
        source: 'design',
        vtlShift: 1.08, speed: 1.12, language: 'japanese', temperature: 0.78, ttsVoice: 'jf_alpha+jf_gongitsune(0.5)',
        directions: 'Light anime heroine.',
    });
    const v4 = restoreRecipe(builtV4);
    assert.equal(v4.version, 4);
    assert.equal(v4.vtlShift, 1.08);
    assert.equal(v4.speed, 1.12);
    assert.equal(v4.language, 'japanese');
    assert.equal(v4.ttsVoice, 'jf_alpha+jf_gongitsune(0.5)');
    assert.ok(synthesisRequest(v4).instruct.includes('Light anime heroine.'));

    const baseTraits = { accent: 'neutral', age: 'young adult', register: 'feminine', pitch: 'mid', texture: 'clear', pace: 'conversational', tone: 'warm' };
    const varied = applyAutoVarietyTraits(baseTraits, 0x213, true);
    assert.ok(
        varied.vtlShift !== undefined || varied.texture !== 'clear' || varied.pace !== 'conversational',
        'autoVariety must differentiate colliding ensemble traits deterministically',
    );

    // 2. OpenAI-TTS / Kokoro expression validation, hash-pool differentiation, /v1/audio/voices caching & 422 blend-strip retry
    const catalog = ['af_heart', 'af_bella', 'af_sky', 'af_nova', 'am_adam', 'am_michael', 'am_onyx', 'bf_emma', 'bm_george'];
    assert.equal(validateOpenAiVoiceExpr('af_heart+af_bella(0.6)', { catalog, supportsBlend: true }), 'af_heart+af_bella(0.6)');
    assert.equal(validateOpenAiVoiceExpr('af_heart+af_bella(0.6)', { catalog, supportsBlend: false }), 'af_heart');
    assert.equal(validateOpenAiVoiceExpr('../etc/passwd', { catalog, supportsBlend: true }), '');
    assert.equal(validateOpenAiVoiceExpr('a+b+c+d', { catalog: ['a', 'b', 'c', 'd'], supportsBlend: true }), '');

    const picked = new Set(['Alice', 'Bea', 'Clara', 'Diana', 'Elena', 'Fiona'].map(name =>
        chooseOpenAiVoice({ voiceHint: { speaker: name, instruct: 'young feminine neutral voice' } }, 'af_heart', {}, { catalog, supportsBlend: true }),
    ));
    assert.ok(picked.size >= 2, 'Kokoro cast hash-pool should spread same-gender characters across distinct catalog voices');

    const receivedPayloads = [];
    const mockTts = http.createServer((req, res) => {
        if (req.url === '/v1/audio/voices') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ voices: catalog }));
            return;
        }
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            receivedPayloads.push(payload);
            if (payload.voice.includes('+')) {
                res.writeHead(422, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'blend unsupported' }));
                return;
            }
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.end(makeSineWav({ seconds: 2.2 }));
        });
    });
    await new Promise(r => mockTts.listen(0, '127.0.0.1', r));
    try {
        const ttsPort = mockTts.address().port;
        const worker = createSpeechWorker(() => false, {
            backend: 'openai-tts',
            endpoint: `http://127.0.0.1:${ttsPort}`,
            model: 'kokoro',
            defaultVoice: 'af_heart',
        });
        const info = await worker.engineInfo();
        assert.equal(info.kind, 'openai-tts');
        assert.equal(info.supportsBlend, true);
        assert.equal(info.voices.length, catalog.length);

        const wav = await worker.render({
            text: 'Watch the rooftops.',
            voiceHint: { speaker: 'Mira', ttsVoice: 'af_heart+af_bella(0.5)', speed: 1.15, instruct: 'whisper softly' },
        });
        validateWav(wav);
        assert.equal(receivedPayloads.length, 2, 'must retry once after 422 stripping +blend');
        assert.equal(receivedPayloads[0].voice, 'af_heart+af_bella(0.5)');
        assert.equal(receivedPayloads[1].voice, 'af_heart');
        assert.equal(receivedPayloads[1].speed, 1.15);
    } finally {
        mockTts.close();
    }

    // 3. Python worker.py: tiered similarity (whisper 0.82/0.84 vs calm 0.973/0.981), x-vector un-transcribed render, whisper target_peak
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const refB64 = makeSineWav({ seconds: 2.5, amplitude: 0.9999 }).toString('base64');
    const pyOut = JSON.parse(execFileSync(py, ['-B', '-c', `
import array, importlib.util, json, math, struct, sys, types
ref_b64 = sys.stdin.read().strip()

class Arr(list):
    ndim = 1
    dtype = float
    def reshape(self, *s): return Arr(self)
    def flatten(self): return Arr(self)
    def copy(self): return Arr(self)
    def astype(self, dt): return Arr(float(v) for v in self)
    def all(self): return all(self)
    def __getitem__(self, k):
        res = super().__getitem__(k)
        return Arr(res) if isinstance(res, list) else res
    def __mul__(self, o): return Arr(a * b for a, b in zip(self, o)) if isinstance(o, (list, Arr)) else Arr(a * o for a in self)
    __rmul__ = __mul__
    def __truediv__(self, o): return Arr(a / o for a in self)

def _frombuffer(buf, dtype=None, offset=0):
    a = array.array("h"); a.frombytes(bytes(buf[offset:])); return Arr(a)
fake_np = types.SimpleNamespace(
    float32=float, int16=int, frombuffer=_frombuffer,
    array=lambda x, dtype=None: Arr(x) if isinstance(x, (list, tuple, Arr)) else Arr([x]),
    asarray=lambda x, dtype=None: Arr(x) if isinstance(x, (list, tuple, Arr)) else Arr([x]),
    empty=lambda n, dtype=None: Arr([0.0] * n),
    zeros=lambda n, dtype=None: Arr([0.0] * n),
    pad=lambda x, pw: Arr([0.0]*pw[0] + list(x) + [0.0]*pw[1]),
    concatenate=lambda parts: Arr(v for p in parts for v in p),
    linspace=lambda a, b, n: Arr([a + (b - a) * (i / max(1, n - 1)) for i in range(n)]),
    max=lambda x: max(x) if len(x) else 0.0,
    abs=lambda x: Arr(abs(v) for v in x) if isinstance(x, (list, Arr)) else abs(x),
    isfinite=lambda x: Arr(math.isfinite(v) for v in x) if isinstance(x, (list, Arr)) else math.isfinite(x),
    dot=lambda a, b: sum(x * y for x, y in zip(a, b)),
    linalg=types.SimpleNamespace(norm=lambda a: math.sqrt(sum(v * v for v in a))),
    flatnonzero=lambda x: [],
)
fake_mx = types.SimpleNamespace(
    float32="f32", clear_cache=lambda: None, eval=lambda *a: None,
    zeros=lambda *a: types.SimpleNamespace(shape=(1, 3, 1)),
    transpose=lambda x, *a: x, concatenate=lambda parts, **k: parts[0],
    tile=lambda *a: None, array=lambda x: x,
    random=types.SimpleNamespace(seed=lambda s: None),
)
written_peaks = []
def _sf_write(buf, audio, sr, **kw):
    written_peaks.append(round(max(abs(v) for v in audio), 3))
    pcm = struct.pack("<" + "h" * len(audio), *[max(-32768, min(32767, int(v * 32767))) for v in audio])
    buf.write(struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(pcm), b"WAVE", b"fmt ", 16, 1, 1, 24000, 48000, 2, 16, b"data", len(pcm)) + pcm)
sys.modules["numpy"] = fake_np
sys.modules["mlx"] = types.SimpleNamespace(core=fake_mx)
sys.modules["mlx.core"] = fake_mx
sys.modules["soundfile"] = types.SimpleNamespace(read=lambda *a, **k: None, write=_sf_write)
sys.modules["mlx_audio"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts.utils"] = types.SimpleNamespace(load_model=lambda p: None)
sys.modules["mlx_audio.tts.models"] = types.SimpleNamespace(qwen3_tts=types.SimpleNamespace())
sys.modules["transformers"] = types.SimpleNamespace(AutoTokenizer=object)

spec = importlib.util.spec_from_file_location("vw_feat", ${JSON.stringify(WORKER_PY)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)

floors = {
    "whisper_long": mod._min_speaker_similarity(60000, mod._similarity_tier("whisper")),
    "scream_long": mod._min_speaker_similarity(60000, mod._similarity_tier("scream")),
    "tender_long": mod._min_speaker_similarity(60000, mod._similarity_tier("tender")),
    "calm_long": mod._min_speaker_similarity(60000, mod._similarity_tier("")),
    "lang_ok": mod._clean_language("Japanese"),
    "lang_bad": mod._clean_language("Klingon"),
}

seen_kwargs = []
class FakeBase:
    speaker_encoder = None
    speech_tokenizer = types.SimpleNamespace(
        encode=lambda x: types.SimpleNamespace(shape=(1, 3, 1)),
        decode=lambda c: (None, 0),
    )
    def generate(self, **kw):
        seen_kwargs.append({k: kw.get(k) for k in ("x_vector_only_mode", "ref_text", "lang_code", "stream")})
        yield types.SimpleNamespace(audio=Arr([0.9] * 6000), sample_rate=24000)

mod.kind = "base"
mod.silent_codes = types.SimpleNamespace(shape=(1, 3, 1))
mod.model = FakeBase()
mod.render({"audio": ref_b64, "seed": 42, "transcript": "", "text": "Stay quiet.", "language": "English", "target_peak": 0.62, "performance": {"delivery": "whisper"}, "progressive": True})
print(json.dumps({"floors": floors, "seen": seen_kwargs, "peaks": written_peaks}), file=mod.pipe)
`], { encoding: 'utf8', input: refB64 }).trim());

    assert.equal(pyOut.floors.whisper_long, 0.84);
    assert.equal(pyOut.floors.scream_long, 0.925);
    assert.equal(pyOut.floors.tender_long, 0.945);
    assert.equal(pyOut.floors.calm_long, 0.981);
    assert.equal(pyOut.floors.lang_ok, 'japanese');
    assert.equal(pyOut.floors.lang_bad, 'english');
    assert.equal(pyOut.seen[0].x_vector_only_mode, true, 'empty transcript must engage x_vector_only_mode');
    assert.equal(Boolean(pyOut.seen[0].stream), false, 'x_vector_only_mode must disable progressive streaming');
    assert.ok(pyOut.peaks[0] <= 0.64 && pyOut.peaks[0] >= 0.60, `whisper target_peak ~0.62 expected (got ${pyOut.peaks[0]})`);
});

test('Zero-Apple everyday expressive delivery triggers, continuing whisper, non-fragmenting chunks, and end-to-end Layer B delivery take routing', async () => {
    const rules = normalizeWorldRules({
        enabled: true,
        name: 'Cozy Cafe',
        narrator: { enabled: true, presetKey: 'intimate-close' },
        voiceDeliveries: [
            { key: 'whisper', label: 'Whisper', words: ['hushed', 'murmured'] },
            { key: 'playful', label: 'Playful', words: ['teased', 'winked'] },
            { key: '__proto__', label: 'Bad', words: ['hack'] },
        ],
    });
    assert.equal(rules.narrator.presetKey, 'intimate-close');
    assert.equal(rules.voiceDeliveries.length, 2);

    // 1. applyMoodDeliveries tags everyday deliveries without Apple FoundationModels
    const soraRow = { entry: { comment: 'Sora', depart_type: 'character', key: ['Sora'], depart_delivery_mood_words: { tender: 'softened, gentle sigh' } } };
    const passageText = 'Sora leaned in and whispered softly. "Don\'t tell anyone about the note."\nThen Sora gave a gentle sigh. "I\'m glad you came."';
    const rawParts = splitSpeech(passageText);
    for (const p of rawParts) {
        if (p.dialogue) p.speaker = 'Sora';
    }
    applyMoodDeliveries(rawParts, { worldRules: rules, findRow: (who) => (who === 'Sora' ? soraRow : null) });
    const speeches = rawParts.filter(p => p.dialogue);
    assert.equal(speeches[0].style, 'whisper', 'built-in whisper cue must tag dialogue automatically');
    assert.equal(speeches[1].style, 'tender', 'per-card depart_delivery_mood_words must tag tender delivery');

    // 2. continuingDelivery carries whisper -> whisper across adjacent passages for @auto speaker
    const carryChat = [
        { chat_metadata: {} },
        { is_user: false, mes: 'Sora whispered, "Meet me by the garden gate."' },
        { is_user: false, mes: '"Bring the lantern too."' },
    ];
    const carrySpans = [{ text: 'Bring the lantern too.', dialogue: true, speaker: 'spk_sora', paragraph: 1 }];
    const carryHist = new Map([[0, [{ id: 'spk_sora', name: 'Sora' }]]]);
    const carried = continuingDelivery(carryChat, 1, carrySpans, new Map([['spk_sora', '@auto']]), carryHist, null, rules);
    assert.equal(carried?.get(0), 'whisper', 'continuingDelivery must carry whisper -> whisper for @auto speakers');

    // 3. speechChunks merges neutral turns for '@auto' speakers, separates them for non-'@auto' expressive voices,
    //    splits on explicit delivery transitions, and emits reaction spans only outside narrator mode
    const neutralParts = [
        { text: 'First beat.', dialogue: true, speaker: 'Sora', paragraph: 1 },
        { text: 'Second beat.', dialogue: true, speaker: 'Sora', paragraph: 1 },
    ];
    const autoChunks = speechChunks(neutralParts, 'full', new Map([['Sora', '@auto']]));
    assert.equal(autoChunks.length, 1, '@auto sentinel must not split consecutive neutral beats into extra chunks');
    assert.equal(autoChunks[0].text, 'First beat. Second beat.');

    const expressiveChunks = speechChunks(neutralParts, 'full', new Map([['Sora', 'preset:Sora']]));
    assert.equal(expressiveChunks.length, 2, 'non-@auto expressive voice must separate neutral beats for tone routing');

    const transitionParts = [
        { text: 'First beat.', dialogue: true, speaker: 'Sora', paragraph: 1 },
        { text: 'Second beat.', dialogue: true, speaker: 'Sora', paragraph: 1, style: 'whisper' },
        { reaction: true, speaker: 'Sora', style: 'gasp' },
    ];
    const autoSources = [];
    const transitionChunks = speechChunks(transitionParts, 'full', new Map([['Sora', '@auto']]), autoSources);
    assert.equal(transitionChunks.length, 3, '@auto speaker must split on explicit delivery change and keep reaction spans');
    assert.equal(transitionChunks[1].style, 'whisper');
    assert.deepEqual(transitionChunks[2], { text: '', reaction: true, speaker: 'Sora', style: 'gasp' });
    assert.equal(autoSources.length, 3);

    const narrOnlyChunks = speechChunks(transitionParts, 'narrator', new Map([['Sora', '@auto']]));
    assert.equal(narrOnlyChunks.some(c => c.reaction), false, 'narrator mode must omit reaction spans');

    // 4. End-to-end voice relay: attach base voice + whisper Layer B delivery take on Elena -> plan & speak routes whisper take + target_peak 0.48 + @narrator!
    const tmpRoot = makeTempDir('depart-play-');
    try {
        const { dirs, integrity } = setupUserDirs(tmpRoot, { worldRules: rules });
        const renderedJobs = [];
        const baseWav = makeSineWav({ seconds: 2.5, freq: 300 });
        const whispWav = makeSineWav({ seconds: 2.5, freq: 520 });
        let renderSeq = 0;
        const worker = {
            available: () => true,
            idleForPreview: () => true,
            engineInfo: async () => ({ kind: 'mlx', model: 'qwen3-tts', voices: [], supportsBlend: false, defaultVoice: '' }),
            render: async (job) => {
                // Snapshot audio buffer before playback.mjs zeroes it in finally
                renderedJobs.push({ ...job, _audioSnapshot: Buffer.isBuffer(job.audio) ? Buffer.from(job.audio) : null });
                renderSeq++;
                return renderSeq === 1 ? Buffer.from(baseWav) : Buffer.from(whispWav);
            },
            pause: () => {},
            close: () => {},
        };
        const voices = createVoiceRelay({
            memory: createMemoryStore(),
            userKey: () => 'alice',
            worker,
            catalog: () => [],
            infer: async () => null,
            cast: async () => null,
            classify: () => {},
        });
        try {
            const req = (body) => ({
                user: { directories: dirs, profile: { handle: 'alice' } },
                body: { avatar: 'Narrator.png', file: 'story', integrity, ...body },
            });
            const cardInfo = await voices.dispatch(req({ action: 'info', card: { book: 'Chat Book 1', uid: 0, name: 'Elena' } }));
            const cardRef = cardInfo.target;
            // Preview & attach Elena's base voice
            const pBase = await voices.dispatch(req({ action: 'preview', card: cardRef, directions: 'Warm alto' }));
            await voices.dispatch(req({ action: 'attach', card: cardRef, ticket: pBase.ticket }));
            // Preview & attach Elena's whisper delivery take
            const pWhisp = await voices.dispatch(req({
                action: 'preview',
                target: { kind: 'card', scope: 'story', card: cardRef, slot: 'whisper' },
                card: cardRef,
                directions: 'Soft breathy whisper',
            }));
            await voices.dispatch(req({
                action: 'attach',
                target: { kind: 'card', scope: 'story', card: cardRef, slot: 'whisper' },
                card: cardRef,
                ticket: pWhisp.ticket,
            }));

            renderedJobs.length = 0;
            const planned = await voices.dispatch(req({
                action: 'plan',
                mode: 'full',
                index: 0,
                expected: 'Elena leaned in and whispered softly. "Keep your voice down."',
            }));
            assert.equal(planned.parts[0].kind, 'narrator');
            assert.equal(planned.parts[0].speakerId, '@narrator');
            const charIdx = planned.parts.findIndex(p => p.kind === 'character');
            assert.ok(charIdx >= 0, 'passage must include Elena dialogue part');
            await voices.dispatch(req({ action: 'speak', token: planned.token, part: charIdx }));
            const speakJob = renderedJobs.find(j => j.text && j.text.includes('Keep your voice down'));
            assert.ok(speakJob, 'worker.render must receive Elena dialogue line');
            assert.equal(speakJob.performance?.delivery, 'whisper');
            assert.equal(speakJob.target_peak, 0.68, 'whisper with Layer B take must apply quiet target_peak (0.68)');
            assert.equal(speakJob._audioSnapshot?.equals(whispWav), true, 'saved Layer B whisper delivery take must be routed to worker');
            assert.equal(speakJob.audio.every(b => b === 0), true, 'playback.mjs must zero-fill voice audio buffer in finally');
        } finally {
            voices.close?.();
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('Pentest & bug-fix regressions: confirmDialog, Try isolation, ReDoS, batch attach, scope/temp attach, WAV dither/Float32, worker.py & v4 archetypes', async () => {
    // 1. C1: confirmDialog resolves true on Confirm and false on Cancel / closeModal
    {
        const makeEl = () => {
            const listeners = new Map();
            const el = {
                hidden: true,
                textContent: '',
                disabled: false,
                children: [],
                style: {},
                classList: { add() {}, remove() {}, toggle() {} },
                addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
                removeEventListener() {},
                click() { for (const fn of (listeners.get('click') || [])) fn({ target: el }); },
                appendChild(c) { this.children.push(c); return c; },
                set innerHTML(_v) { this.children = []; },
                get innerHTML() { return ''; },
                contains() { return false; },
                querySelector() { return null; },
                querySelectorAll() { return []; },
                focus() {},
            };
            return el;
        };
        const prevDoc = globalThis.document;
        globalThis.document = {
            createElement: () => makeEl(),
            body: { classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { style: { setProperty() {}, removeProperty() {} } },
            activeElement: null,
            contains: () => false,
        };
        try {
            const footer = makeEl();
            const dialogs = createUiDialogs({
                toastStackEl: makeEl(),
                modalBackdropEl: makeEl(),
                modalTitleEl: makeEl(),
                modalBodyEl: makeEl(),
                modalFooterEl: footer,
                closeBtn: makeEl(),
                dialogEl: makeEl(),
            });
            const pConfirm = dialogs.confirmDialog({ title: 'Delete?', message: 'Sure?', confirmLabel: 'Yes', cancelLabel: 'No' });
            footer.children[1].click();
            assert.equal(await pConfirm, true, 'confirmDialog must resolve true when Confirm is clicked');

            const pCancel = dialogs.confirmDialog({ title: 'Delete?', message: 'Sure?', confirmLabel: 'Yes', cancelLabel: 'No' });
            footer.children[0].click();
            assert.equal(await pCancel, false, 'confirmDialog must resolve false when Cancel is clicked');

            const pDismiss = dialogs.confirmDialog({ title: 'Delete?', message: 'Sure?' });
            dialogs.closeModal({ force: true });
            assert.equal(await pDismiss, false, 'confirmDialog must resolve false on forced close');
        } finally {
            globalThis.document = prevDoc;
        }
    }

    // 2. B3: ReDoS hardening catches chained/grouped quantifiers without breaking safe patterns
    assert.equal(isUnsafeRegexPattern('(?:a+a+){8}b'), true, 'repeated group with inner quantifiers must be rejected');
    assert.equal(isUnsafeRegexPattern('(?:a+){8}b'), true, 'repeated group with non-space quantifier > 4 must be rejected');
    assert.equal(isUnsafeRegexPattern('(?:\\s+){8}'), true, 'repeated whitespace-only quantifier group > 4 must be rejected');
    assert.equal(isUnsafeRegexPattern('a+'.repeat(10)), true, 'excessive chained quantifiers per branch must be rejected');
    assert.equal(isUnsafeRegexPattern('(?:(?:dirty|old),?\\s+){0,4}'), false, 'bounded literal alternation group must stay allowed');

    // 3. A9 & A14: Float32 >1.5 spike rejected as voice_upload_invalid; TPDF dither breaks bit-exact fixed point
    {
        const frames = 24000 * 2.5;
        const f32 = Buffer.alloc(44 + frames * 4);
        f32.write('RIFF', 0, 'ascii');
        f32.writeUInt32LE(36 + frames * 4, 4);
        f32.write('WAVEfmt ', 8, 'ascii');
        f32.writeUInt32LE(16, 16);
        f32.writeUInt16LE(3, 20); // IEEE Float32
        f32.writeUInt16LE(1, 22);
        f32.writeUInt32LE(24000, 24);
        f32.writeUInt32LE(24000 * 4, 28);
        f32.writeUInt16LE(4, 32);
        f32.writeUInt16LE(32, 34);
        f32.write('data', 36, 'ascii');
        f32.writeUInt32LE(frames * 4, 40);
        f32.writeFloatLE(3.4e38, 44);
        assert.throws(() => reconstructUploadedWav(f32), (err) => err?.code === 'voice_upload_invalid');

        const first = reconstructUploadedWav(makeSineWav({ seconds: 2.5, amplitude: 0.87 })).wav;
        const second = reconstructUploadedWav(first).wav;
        assert.equal(first.equals(second), false, 'HPF + 1-LSB TPDF dither must prevent bit-exact fixed point');
    }

    // 4. B11 & B12: explicit classic-literary overrides World Pack narrator; v4 archetype recipes recognized
    {
        const packRules = { narrator: { enabled: true, presetKey: 'hardboiled-noir' } };
        const overrideClassic = resolveNarratorVoice(packRules, undefined, { narratorPreset: 'classic-literary' });
        assert.equal(overrideClassic.isDefault, true);
        assert.equal(overrideClassic.narratorPreset, 'classic-literary');
        assert.equal(overrideClassic.recipe.seed, 9125);

        const v4Arch = newRecipe({
            ...voiceFields({ accent: 'Scottish', age: 'elderly', register: 'masculine', pitch: 'low', texture: 'raspy', pace: 'measured', tone: 'stern' }),
            archetype: 'automaton',
            subtype: 'elder',
            vtlShift: 0.92,
            language: 'german',
        });
        assert.equal(v4Arch.version, 4);
        assert.equal(isArchetypeRecipe(v4Arch), true, 'v4 recipes with archetype+subtype must be recognized by isArchetypeRecipe');
    }

    // 5. B1, B2, B4, C3, C6, H4: Express HTTP integration checks
    const tmpRoot = makeTempDir('depart-pentest-');
    try {
        const alice = setupUserDirs(tmpRoot, { worldRules: { enabled: true, name: 'Test World' } });
        const memory = createMemoryStore();
        const tryStory = memory.create('alice', { file: 'Depart Try pt', avatar: 'Narrator.png', book: 'Chat Book Try pt', isolated: true });
        const tryIntegrity = '44444444-5555-4666-8777-888888888888';
        memory.saveChat('alice', tryStory, [
            { chat_metadata: { integrity: tryIntegrity, book: tryStory.book, depart: { tryId: tryStory.id, isolate: true, forkOf: { temporary: true } } } },
            { is_user: false, is_system: false, mes: 'The rain tapped at the glass.' },
        ]);

        const fakeWorker = {
            available: () => true,
            idleForPreview: () => true,
            engineInfo: async () => ({ kind: 'mlx', model: 'qwen3-tts', voices: [], supportsBlend: false, defaultVoice: '' }),
            render: async () => makeSineWav({ seconds: 2.2 }),
            pause: () => {},
            close: () => {},
        };
        const voices = createVoiceRelay({
            memory,
            userKey: () => 'alice',
            worker: fakeWorker,
            catalog: () => [],
            infer: async () => null,
            cast: async () => null,
            classify: () => {},
        });
        const app = express();
        app.use((req, _res, next) => { req.user = { directories: alice.dirs, profile: { handle: 'alice' } }; next(); });
        app.post('/api/relay/voices', express.json({ limit: '256kb', inflate: false }), voices.handle);
        const server = http.createServer(app);
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const { port } = server.address();
        const post = async (body, { tryHdr = false } = {}) => {
            const res = await fetch(`http://127.0.0.1:${port}/api/relay/voices`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(tryHdr ? { 'x-depart-try': '1' } : {}) },
                body: JSON.stringify(body),
            });
            return { status: res.status, data: await res.json().catch(() => ({})) };
        };

        try {
            const storyBase = { avatar: 'Narrator.png', file: 'story', integrity: alice.integrity };
            const tryBase = { avatar: 'Narrator.png', file: tryStory.file, tryId: tryStory.id, integrity: tryIntegrity };

            // B1: Try revoice targeting player:default must fail closed with 403
            const tryRevoiceDef = await post({
                ...tryBase, action: 'revoice', target: { kind: 'player', scope: 'default' }, designTicket: 'nope',
            }, { tryHdr: true });
            assert.equal(tryRevoiceDef.status, 403, 'Try revoice targeting player:default must return 403');

            // B2: X-Depart-Try: 1 against a saved story must fail closed with 403
            const spoofTrySaved = await post({ ...storyBase, action: 'settings', turns: 25 }, { tryHdr: true });
            assert.equal(spoofTrySaved.status, 403, 'X-Depart-Try: 1 against saved story must return 403');

            // H4: Standalone library-load targeting player:default saves directly to disk without open story
            const savedLib = saveLibraryEntry(alice.dirs.root, {
                name: 'My Hero', recipe: newRecipe(voiceFields({ accent: 'Irish', tone: 'warm' })), audio: makeSineWav({ seconds: 2.2 }),
            });
            const loadStand = await post({ action: 'library-load', libraryId: savedLib.id, target: { kind: 'player', scope: 'default' } });
            assert.equal(loadStand.status, 200);
            assert.equal(loadStand.data.ok, true);
            assert.ok(readPlayerDefault(alice.dirs.root), 'standalone library-load must persist player-default');

            // C3: Player scope toggle (preview default -> attach story, and preview story -> attach default)
            const pDef = await post({ ...storyBase, action: 'preview', target: { kind: 'player', scope: 'default' }, directions: 'Warm alto' });
            assert.equal(pDef.status, 200);
            const aStory = await post({ ...storyBase, action: 'attach', target: { kind: 'player', scope: 'story' }, ticket: pDef.data.ticket });
            assert.equal(aStory.status, 200, 'player ticket staged under default must attach cleanly to story scope');

            const pStory = await post({ ...storyBase, action: 'preview', target: { kind: 'player', scope: 'story' }, directions: 'Crisp baritone' });
            assert.equal(pStory.status, 200);
            const aDef = await post({ ...storyBase, action: 'attach', target: { kind: 'player', scope: 'default' }, ticket: pStory.data.ticket });
            assert.equal(aDef.status, 200, 'player ticket staged under story must attach cleanly to default scope');

            // B4: Multi-ticket batch attach commits all tickets sharing a batchId + rejects cross-slot smuggling
            const cardInfo = await post({ ...storyBase, action: 'info', card: { book: 'Chat Book 1', uid: 0, name: 'Elena' } });
            const cardRef = cardInfo.data.target;
            const pBase = await post({ ...storyBase, action: 'preview', card: cardRef, directions: 'Clear alto' });
            assert.equal((await post({ ...storyBase, action: 'attach', card: cardRef, ticket: pBase.data.ticket })).status, 200);

            const bid = 'batch_multi_01';
            const pw = await post({
                ...storyBase, action: 'preview', target: { kind: 'card', scope: 'story', card: cardRef, slot: 'whisper' },
                card: cardRef, batchId: bid, keepSiblings: false, directions: 'Soft whisper',
            });
            const pa = await post({
                ...storyBase, action: 'preview', target: { kind: 'card', scope: 'story', card: cardRef, slot: 'angry' },
                card: cardRef, batchId: bid, keepSiblings: true, directions: 'Sharp anger',
            });
            assert.equal(pw.status, 200);
            assert.equal(pa.status, 200);

            // Cross-slot smuggling: whisper ticket cannot attach to angry slot
            const badSlot = await post({
                ...storyBase, action: 'attach', target: { kind: 'card', scope: 'story', card: cardRef, slot: 'angry' },
                card: cardRef, ticket: pw.data.ticket,
            });
            assert.ok(badSlot.status >= 400, 'whisper ticket must not attach to angry slot');

            // Multi-ticket batch attach succeeds for both tickets sharing batchId
            const multiAttach = await post({
                ...storyBase, action: 'attach', target: { kind: 'card', scope: 'story', card: cardRef },
                card: cardRef,
                tickets: [{ slot: 'whisper', ticket: pw.data.ticket }, { slot: 'angry', ticket: pa.data.ticket }],
            });
            assert.equal(multiAttach.status, 200, 'multi-ticket batch attach must commit all takes without self-eviction');
            const afterInfo = await post({ ...storyBase, action: 'info', card: cardRef });
            assert.equal(afterInfo.data.deliveryTakes?.whisper?.exists, true);
            assert.equal(afterInfo.data.deliveryTakes?.angry?.exists, true);
        } finally {
            server.close();
            voices.close?.();
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 6. A5 & A7: Python worker.py design_only skips VTL and Opening holds until min_check
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const pyReg = JSON.parse(execFileSync(py, ['-B', '-c', `
import importlib.util, json, math, struct, sys, types

class Arr(list):
    ndim = 1
    dtype = float
    def reshape(self, *s): return Arr(self)
    def flatten(self): return Arr(self)
    def copy(self): return Arr(self)
    def astype(self, dt): return Arr(float(v) for v in self)
    def all(self): return all(self)
    def fill(self, v):
        for i in range(len(self)): self[i] = v
    def __getitem__(self, k):
        res = super().__getitem__(k)
        return Arr(res) if isinstance(res, list) else res
    def __mul__(self, o): return Arr(a * b for a, b in zip(self, o)) if isinstance(o, (list, Arr)) else Arr(a * o for a in self)
    __rmul__ = __mul__

fake_np = types.SimpleNamespace(
    float32=float, int16=int,
    array=lambda x, dtype=None: Arr(x) if isinstance(x, (list, tuple, Arr)) else Arr([x]),
    asarray=lambda x, dtype=None: Arr(x) if isinstance(x, (list, tuple, Arr)) else Arr([x]),
    empty=lambda n, dtype=None: Arr([0.0] * n),
    zeros=lambda n, dtype=None: Arr([0.0] * n),
    concatenate=lambda parts: Arr(v for p in parts for v in p),
    linspace=lambda a, b, n: Arr([a + (b - a) * (i / max(1, n - 1)) for i in range(n)]),
    max=lambda x: max(x) if len(x) else 0.0,
    abs=lambda x: Arr(abs(v) for v in x) if isinstance(x, (list, Arr)) else abs(x),
    isfinite=lambda x: Arr(math.isfinite(v) for v in x) if isinstance(x, (list, Arr)) else math.isfinite(x),
)
fake_mx = types.SimpleNamespace(float32="f32", clear_cache=lambda: None, eval=lambda *a: None, array=lambda x: x, random=types.SimpleNamespace(seed=lambda s: None))
sys.modules["numpy"] = fake_np
sys.modules["mlx"] = types.SimpleNamespace(core=fake_mx)
sys.modules["mlx.core"] = fake_mx
sys.modules["soundfile"] = types.SimpleNamespace(read=lambda *a, **k: None, write=lambda buf, a, sr, **k: buf.write(b"00"))
sys.modules["mlx_audio"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts.utils"] = types.SimpleNamespace(load_model=lambda p: None)
sys.modules["mlx_audio.tts.models"] = types.SimpleNamespace(qwen3_tts=types.SimpleNamespace())
sys.modules["transformers"] = types.SimpleNamespace(AutoTokenizer=object)

spec = importlib.util.spec_from_file_location("vw_reg", ${JSON.stringify(WORKER_PY)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)

vtl_calls = []
mod.shift_vtl = lambda x, sr, f: (vtl_calls.append(f), x)[1]
mod.model = types.SimpleNamespace(
    generate_voice_design=lambda **kw: [types.SimpleNamespace(audio=Arr([0.5] * 4800), sample_rate=24000)],
)
mod.design_seeded_voice({"instruct": "Warm alto", "vtl_shift": 1.15}, "Hello there.", design_only=True)

checked_lens = []
op = mod.Opening(check=lambda ch: checked_lens.append(len(ch)), min_check=24000)
op.push(types.SimpleNamespace(audio=Arr([0.5] * 20000), sample_rate=24000))
after_first = len(op.ready)
op.push(types.SimpleNamespace(audio=Arr([0.5] * 6000), sample_rate=24000))
after_second = len(op.ready)
print(json.dumps({"vtl_calls": vtl_calls, "checked_lens": checked_lens, "after_first": after_first, "after_second": after_second}), file=mod.pipe)
`], { encoding: 'utf8' }).trim().split('\n').pop());

    assert.equal(pyReg.vtl_calls.length, 0, 'design_only must skip shift_vtl so 2-phase revoice does not double-shift');
    assert.equal(pyReg.after_first, 0, 'Opening must hold 20000-sample chunk when min_check=24000');
    assert.equal(pyReg.checked_lens[0], 26000, 'Opening must run drift check once min_check is reached');
    assert.equal(pyReg.after_second, 1, 'Opening must emit first streamed chunk after passing drift check');
});

test('Playtest regressions (Bugs #1-#9): temp->card attach, accent/gender inference, Kokoro catalog & 422 downgrade, seed audition, blendSources, unconfigured settings, hidden upload, rapid delete', async () => {
    // Bug #2 & #3: chooseOpenAiVoice accent disambiguation + Kokoro catalog fallback when autoVariety=false
    const kokoroCatalog = ['af_heart', 'af_bella', 'bf_emma', 'am_adam', 'am_onyx', 'bm_george', 'bm_lewis'];
    assert.equal(
        chooseOpenAiVoice({ instruct: 'English with a neutral accent. Young feminine voice.' }, 'alloy', {}, { catalog: [] }),
        'nova',
        'Bug #2: neutral English must not misclassify as British (shimmer)',
    );
    assert.equal(
        chooseOpenAiVoice({ instruct: 'American English with a natural American accent. Adult masculine voice.' }, 'alloy', {}, { catalog: [] }),
        'echo',
        'Bug #2: American English must not misclassify as British (fable)',
    );
    assert.equal(
        chooseOpenAiVoice({ instruct: 'British English with a clear southern English accent. Young feminine voice.' }, 'alloy', {}, { catalog: [] }),
        'shimmer',
        'Bug #2: explicit British English still picks British voice',
    );
    assert.equal(
        chooseOpenAiVoice({ instruct: 'English accent, adult masculine voice.' }, 'alloy', {}, { catalog: [] }),
        'fable',
        'Bug #2: explicit English accent still picks British voice',
    );
    assert.equal(
        chooseOpenAiVoice({ voiceHint: { instruct: 'English with a neutral accent. Feminine.', autoVariety: false } }, 'alloy', {}, { catalog: kokoroCatalog }),
        'af_heart',
        'Bug #3: autoVariety=false with Kokoro catalog must pick canonical catalog voice, not nova',
    );
    assert.equal(
        chooseOpenAiVoice({ voiceHint: { instruct: 'British English. Feminine.', autoVariety: false } }, 'alloy', {}, { catalog: kokoroCatalog }),
        'bf_emma',
        'Bug #3: autoVariety=false British feminine must pick bf_emma from Kokoro catalog',
    );
    assert.equal(
        chooseOpenAiVoice({ voiceHint: { instruct: 'American English. Deep low baritone masculine.', autoVariety: false } }, 'alloy', {}, { catalog: kokoroCatalog }),
        'am_onyx',
        'Bug #3: autoVariety=false deep masculine must pick am_onyx from Kokoro catalog',
    );
    assert.equal(
        chooseOpenAiVoice({ voiceHint: { instruct: 'British English. Masculine.', autoVariety: false } }, 'alloy', {}, { catalog: kokoroCatalog }),
        'bm_george',
        'Bug #3: autoVariety=false British masculine must pick bm_george from Kokoro catalog',
    );

    // Bug #2: cardDesignRequest includes depart_looks & depart_fixed
    const femaleReq = cardDesignRequest({
        depart_type: 'character',
        comment: 'Sora',
        content: 'Skilled navigator.',
        depart_fixed: 'She carries a brass compass.',
        depart_looks: 'Tall woman with braided hair.',
    });
    assert.match(femaleReq.prompt, /Tall woman/, 'Bug #2: cardDesignRequest must include depart_looks');
    assert.match(femaleReq.prompt, /She carries/, 'Bug #2: cardDesignRequest must include depart_fixed');

    // Bug #4: help-views.js distinct Hybrid block option copy
    const hybridHtml = String(renderStoryStep({
        apiDraft: { mode: 'hybrid', storyRoute: 'api', helperRoute: 'local', remoteTries: 'auto', maxContext: 32768 },
        storyDraft: {},
        data: { current: { connected: false, backend: 'none' }, localFiles: {}, api: {} },
    }));
    assert.match(hybridHtml, /Never allow remote Tries \(strict block\)/, 'Bug #4: Hybrid block option must have distinct label');

    // Bug #1, #2 (directTts), #3 (lazy listVoices + 422 blend recipe downgrade), #6 (audition seed), #7 (blendSources + Narrator synthesis + fast-fail detail), #8 (unconfigured no-story settings)
    const tmpRoot = makeTempDir('depart-playtest-reg-');
    try {
        const alice = setupUserDirs(tmpRoot, { worldRules: { enabled: true, name: 'Playtest World' } });
        // Add a second story passage with an uncarded speaker "Tess" so recent/temp speaker exists
        const storyFile = path.join(alice.dirs.chats, 'Narrator', 'story.jsonl');
        fs.appendFileSync(storyFile, JSON.stringify({
            is_user: false,
            is_system: false,
            mes: 'Tess stepped from the doorway. "We leave at sunrise."',
        }) + '\n');
        // Add an unvoiced character card "Maren" whose only gender cue is in depart_looks
        const bookFile = path.join(alice.dirs.worlds, 'Chat Book 1.json');
        const bookJson = JSON.parse(fs.readFileSync(bookFile, 'utf8'));
        bookJson.entries['1'] = {
            uid: 1,
            comment: 'Maren',
            depart_type: 'character',
            key: ['Maren'],
            content: 'Archivist.',
            depart_looks: 'A quiet woman with silver spectacles.',
            disable: false,
        };
        fs.writeFileSync(bookFile, JSON.stringify(bookJson));

        const memory = createMemoryStore();
        const renderJobs = [];
        let workerAvailable = true;
        const fakeMlxWorker = {
            available: () => workerAvailable,
            idleForPreview: () => true,
            engineInfo: async () => ({ kind: 'mlx', model: 'qwen3-tts', voices: [], supportsBlend: false, defaultVoice: '' }),
            render: async (job) => {
                renderJobs.push(job);
                return makeSineWav({ seconds: 2.2 });
            },
            pause: () => {},
            close: () => {},
        };
        const voices = createVoiceRelay({
            memory,
            userKey: () => 'alice',
            worker: fakeMlxWorker,
            catalog: () => [],
            infer: async () => null,
            cast: async () => null,
            classify: () => {},
        });
        const app = express();
        app.use((req, _res, next) => { req.user = { directories: alice.dirs, profile: { handle: 'alice' } }; next(); });
        app.post('/api/relay/voices', express.json({ limit: '256kb', inflate: false }), voices.handle);
        const server = http.createServer(app);
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const { port } = server.address();
        const post = async (body, { tryHdr = false } = {}) => {
            const res = await fetch(`http://127.0.0.1:${port}/api/relay/voices`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(tryHdr ? { 'x-depart-try': '1' } : {}) },
                body: JSON.stringify(body),
            });
            return { status: res.status, data: await res.json().catch(() => ({})) };
        };

        try {
            const storyBase = { avatar: 'Narrator.png', file: 'story', integrity: alice.integrity };

            // Bug #8: no-story settings works read-only and reports available: false when unconfigured, while failing closed on X-Depart-Try: 1
            workerAvailable = false;
            const noStorySet = await post({ action: 'settings' });
            assert.equal(noStorySet.status, 200, 'Bug #8: read-only settings without open story must return 200');
            assert.equal(noStorySet.data.available, false, 'Bug #8: unconfigured TTS must report available: false');
            const noStoryTry = await post({ action: 'settings' }, { tryHdr: true });
            assert.equal(noStoryTry.status, 403, 'Bug #8: X-Depart-Try: 1 without story must fail closed with 403');
            workerAvailable = true;

            // Bug #6: audition-archetype honors explicit seed
            renderJobs.length = 0;
            const audRes = await post({
                action: 'audition-archetype',
                archetypeId: 'narrator',
                subtype: { id: 'preview', accent: 'American', register: 'masculine', tone: 'warm', seed: 123456 },
            });
            assert.equal(audRes.status, 200);
            assert.equal(renderJobs.at(-1)?.seed, 123456, 'Bug #6: audition-archetype must preserve configured seed');

            // Bug #7: blendSources excludes unvoiced cards & unvoiced @player, always includes @narrator on MLX
            const marenInfo = await post({ ...storyBase, action: 'info', card: { book: 'Chat Book 1', uid: 1, name: 'Maren' } });
            assert.equal(marenInfo.status, 200);
            const marenRef = marenInfo.data.target;
            assert.deepEqual(
                marenInfo.data.blendSources.map(b => b.id),
                ['@narrator'],
                'Bug #7: unvoiced cards and unvoiced player must not appear in blendSources',
            );

            // Bug #7: preview phase=design with unvoiced card fails fast (400 + detail) before calling render
            const jobsBeforeBadBlend = renderJobs.length;
            const badBlend = await post({
                ...storyBase,
                action: 'preview',
                card: marenRef,
                target: { kind: 'card', scope: 'story', card: marenRef },
                phase: 'design',
                blendFrom: { kind: 'card', card: { book: 'Chat Book 1', uid: 0, name: 'Elena' } },
                directions: 'Warm voice',
            });
            assert.equal(badBlend.status, 400, 'Bug #7: blending unvoiced card must fail fast with 400');
            assert.ok(badBlend.data.detail?.length > 5, 'Bug #7: 400 error must surface human-readable detail');
            assert.equal(renderJobs.length, jobsBeforeBadBlend, 'Bug #7: fast-fail must not burn Phase 1 render');

            // Bug #7: Match another -> Narrator succeeds on non-default genre preset even without storybook/narrator.wav
            assert.equal((await post({ ...storyBase, action: 'settings', narratorPreset: 'warm-modern' })).status, 200);
            const narrPhase1 = await post({
                ...storyBase,
                action: 'preview',
                card: marenRef,
                target: { kind: 'card', scope: 'story', card: marenRef },
                phase: 'design',
                blendFrom: { kind: 'narrator' },
                directions: 'Gentle cadence',
            });
            assert.equal(narrPhase1.status, 200);
            const narrPhase2 = await post({
                ...storyBase,
                action: 'revoice',
                card: marenRef,
                target: { kind: 'card', scope: 'story', card: marenRef },
                designTicket: narrPhase1.data.ticket,
                blendFrom: { kind: 'narrator' },
            });
            assert.equal(narrPhase2.status, 200, 'Bug #7: revoice against unrecorded genre-preset Narrator must synthesize & succeed');
            // Check inferred register for Maren (whose female cue is only in depart_looks!)
            assert.equal(narrPhase2.data.recipe?.register, 'feminine', 'Bug #2: MLX card preview without explicit traits must infer feminine from depart_looks');

            // Bug #1: Temp speaker -> auto-created same-name card attach succeeds (200)
            const planRes = await post({
                ...storyBase,
                action: 'plan',
                mode: 'full',
                index: 1,
                expected: 'Tess stepped from the doorway. "We leave at sunrise."',
            });
            assert.equal(planRes.status, 200);
            const tessPart = planRes.data.parts.find(p => p.label === 'Tess');
            assert.ok(tessPart?.speakerId, 'Tess must be recognized as temp speaker');
            const tempPrev = await post({
                ...storyBase,
                action: 'preview',
                target: { kind: 'temp', id: tessPart.speakerId },
                directions: 'Brisk determined voice',
            });
            assert.equal(tempPrev.status, 200);
            // Auto-create same-name card "Tess" in book
            const updatedBook = JSON.parse(fs.readFileSync(bookFile, 'utf8'));
            updatedBook.entries['2'] = { uid: 2, comment: 'Tess', depart_type: 'character', key: ['Tess'], content: 'Scout.', disable: false };
            fs.writeFileSync(bookFile, JSON.stringify(updatedBook));
            const tessCardInfo = await post({ ...storyBase, action: 'info', card: { book: 'Chat Book 1', uid: 2, name: 'Tess' } });
            assert.equal(tessCardInfo.status, 200);
            const tessAttach = await post({
                ...storyBase,
                action: 'attach',
                target: { kind: 'card', scope: 'story', card: tessCardInfo.data.target },
                card: tessCardInfo.data.target,
                sourceId: tessPart.speakerId,
                ticket: tempPrev.data.ticket,
            });
            assert.equal(tessAttach.status, 200, 'Bug #1: attaching staged temp ticket to auto-created same-name card must succeed');
            // Cross-target narrator ticket must still fail to attach to Tess's card
            const narrPrev = await post({ ...storyBase, action: 'preview', target: { kind: 'narrator', scope: 'story' }, directions: 'Deep narrator' });
            const crossAttach = await post({
                ...storyBase,
                action: 'attach',
                target: { kind: 'card', scope: 'story', card: tessCardInfo.data.target },
                card: tessCardInfo.data.target,
                sourceId: tessPart.speakerId,
                ticket: narrPrev.data.ticket,
            });
            assert.ok(crossAttach.status >= 400, 'Bug #1 guard: @narrator ticket must never attach to card');
        } finally {
            server.close();
            voices.close?.();
        }

        // Bug #3: OpenAI-TTS lazy listVoices in render() + 422 blend downgrade strips '+' from staged recipe
        let listCalls = 0;
        const speechPayloads = [];
        const mockKokoro = http.createServer((req, res) => {
            if (req.method === 'GET' && req.url === '/v1/audio/voices') {
                listCalls++;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ voices: kokoroCatalog }));
                return;
            }
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                speechPayloads.push(payload);
                if (String(payload.voice || '').includes('+')) {
                    res.writeHead(422, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ error: 'blend unsupported' }));
                    return;
                }
                res.writeHead(200, { 'content-type': 'audio/wav' });
                res.end(makeSineWav({ seconds: 2.2 }));
            });
        });
        await new Promise(r => mockKokoro.listen(0, '127.0.0.1', r));
        const oaiWorker = createSpeechWorker(() => false, {
            backend: 'openai-tts',
            endpoint: `http://127.0.0.1:${mockKokoro.address().port}`,
            model: 'kokoro',
            defaultVoice: 'af_heart',
        });
        const oaiVoices = createVoiceRelay({
            memory,
            userKey: () => 'alice',
            worker: oaiWorker,
            catalog: () => [],
            infer: async () => null,
            cast: async () => null,
            classify: () => {},
        });
        try {
            // Lazy listVoices on first render without calling engineInfo() first
            await oaiWorker.render({
                text: 'Ready when you are.',
                voiceHint: { instruct: 'English with a neutral accent. Young feminine.', autoVariety: false },
            });
            assert.equal(listCalls, 1, 'Bug #3: render() must lazy-warm /v1/audio/voices once');
            assert.equal(speechPayloads[0].voice, 'af_heart', 'Bug #3: lazy catalog must produce af_heart instead of nova');

            // Studio preview with blend '+' against 422 server downgrades recipe.ttsVoice
            const storyBase = { avatar: 'Narrator.png', file: 'story', integrity: alice.integrity };
            const fakeReq = (body) => ({ body, headers: {}, user: { directories: alice.dirs, profile: { handle: 'alice' } } });
            const infoMaren = await oaiVoices.dispatch(fakeReq({ ...storyBase, action: 'info', card: { book: 'Chat Book 1', uid: 1, name: 'Maren' } }));
            const prevBlend = await oaiVoices.dispatch(fakeReq({
                ...storyBase,
                action: 'preview',
                card: infoMaren.target,
                target: { kind: 'card', scope: 'story', card: infoMaren.target },
                ttsVoice: 'af_heart+af_bella(0.5)',
            }));
            assert.equal(prevBlend.recipe?.ttsVoice, 'af_heart', 'Bug #3: 422 blend retry must strip + from staged recipe.ttsVoice');
            assert.equal(prevBlend.recipe?.register, 'feminine', 'Bug #2: directTts preview must infer feminine from depart_looks');
        } finally {
            oaiVoices.close?.();
            mockKokoro.close();
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Bug #5: openVoiceUploadModal accepts file when document.hidden === true and rejects silent clip immediately on decode
    {
        const prevDoc = globalThis.document;
        const prevAC = globalThis.AudioContext;
        const prevWin = globalThis.window;
        let lastBodyHtml = '';
        let fileInputListener = null;
        let lastButtons = [];
        const bodyMock = {
            get innerHTML() { return lastBodyHtml; },
            set innerHTML(v) { lastBodyHtml = v; },
            querySelector(sel) {
                if (sel === '#vuFile') {
                    return {
                        value: 'fakepath',
                        addEventListener: (ev, fn) => { if (ev === 'change') fileInputListener = fn; },
                    };
                }
                return null;
            },
        };
        let decodedSamples = new Float32Array(24000 * 3);
        globalThis.document = { hidden: true, addEventListener() {}, removeEventListener() {} };
        globalThis.window = { addEventListener() {}, removeEventListener() {} };
        globalThis.AudioContext = class {
            async decodeAudioData() {
                return {
                    sampleRate: 24000,
                    length: decodedSamples.length,
                    numberOfChannels: 1,
                    getChannelData: () => decodedSamples,
                };
            }
            async close() {}
        };
        try {
            let onCloseFn = null;
            openVoiceUploadModal({
                openModal: ({ onMount, onClose }) => {
                    onCloseFn = onClose;
                    const api = { setButtons: (b) => { lastButtons = b; }, close: () => onClose?.() };
                    onMount(bodyMock, api);
                    return api;
                },
                audio: { stop() {}, unlockGesture() {} },
                uploadRequest: async () => ({}),
                toast: () => {},
                maxDurationSec: 15,
            });
            // 1. Silent 3s file while document.hidden === true must decode & immediately show silence error
            const fakeFile = { name: 'silent.wav', size: 1024, type: 'audio/wav', arrayBuffer: async () => new ArrayBuffer(16) };
            fileInputListener({ target: { files: [fakeFile], value: 'silent.wav' } });
            await new Promise(r => setTimeout(r, 20));
            assert.match(lastBodyHtml, /silent or too quiet/i, 'Bug #5: silent short clip must be rejected immediately on decode even when document.hidden is true');
            assert.equal(lastButtons[1]?.disabled, true, 'Bug #5: Upload button must stay disabled after silent rejection');

            // 2. Audible 3s file while document.hidden === true must succeed
            decodedSamples = new Float32Array(24000 * 3);
            for (let i = 0; i < decodedSamples.length; i++) decodedSamples[i] = Math.sin(2 * Math.PI * 330 * (i / 24000)) * 0.4;
            const audibleFile = { name: 'voice.wav', size: 1024, type: 'audio/wav', arrayBuffer: async () => new ArrayBuffer(16) };
            const tgt = { files: [audibleFile], value: 'voice.wav' };
            fileInputListener({ target: tgt });
            await new Promise(r => setTimeout(r, 20));
            assert.equal(tgt.value, '', 'Bug #5: file input value must reset so picking same file again works');
            assert.match(lastBodyHtml, /Clip ready/, 'Bug #5: audible file selected while document.hidden === true must load cleanly');
            assert.equal(lastButtons[1]?.disabled, false, 'Bug #5: Upload button must enable once audible clip loads');
            onCloseFn?.();
        } finally {
            globalThis.document = prevDoc;
            globalThis.AudioContext = prevAC;
            globalThis.window = prevWin;
        }
    }

    // Bug #9: Rapid back-to-back deletePassageImage works while previous api.deleteImage is still in flight
    {
        const prevConfirm = globalThis.confirm;
        const msg = {
            mes: 'Scene.',
            extra: {
                media: [
                    { url: '/user/images/Narrator/a.png', title: 'A' },
                    { url: '/user/images/Narrator/b.png', title: 'B' },
                ],
                media_index: 1,
            },
        };
        const store = {
            state: { session: { generation: 1, lines: [{ chat_metadata: {} }, msg], tryId: '' } },
            isCurrent: (g) => g === 1,
            getMeta: () => ({}),
            activeSettings: () => ({}),
            getMessages: () => [msg],
        };
        const deletedUrls = [];
        let releaseFirstUnlink = null;
        const painter = createPainterController({
            store,
            api: {
                deleteImage: async ({ path: p }) => {
                    deletedUrls.push(p);
                    if (deletedUrls.length === 1) await new Promise(r => { releaseFirstUnlink = r; });
                },
            },
            toast: () => {},
            persistStory: async () => ({}),
            onRender: () => {},
            pollMs: 0,
        });
        globalThis.confirm = () => true;
        try {
            const p1 = painter.deletePassageImage(0, 1); // deletes B; persistStory settles, api.deleteImage pauses
            await new Promise(r => setTimeout(r, 15));
            assert.equal(msg.extra.media.length, 1);
            const p2 = painter.deletePassageImage(0, 0); // deletes A while B's api.deleteImage is still in flight
            await new Promise(r => setTimeout(r, 15));
            releaseFirstUnlink?.();
            await Promise.all([p1, p2]);
            assert.equal(msg.extra.media, undefined, 'Bug #9: second image delete must not be dropped while first api.deleteImage is in flight');
            assert.deepEqual(deletedUrls, ['/user/images/Narrator/b.png', '/user/images/Narrator/a.png']);
        } finally {
            globalThis.confirm = prevConfirm;
        }
    }
});
