/**
 * Depart Web UI Studios Tests.
 * Covers Painter, Picture Cards, Continuity UI, Extras scrubbed debug report,
 * Voice Audio playback & skip controls, World Pack & extraBooks UI, and AI settings.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { venvPythonPath } from '../server/platform.mjs';
import { createStore } from '../web/js/store.js';
import { streamRelayTurn } from '../web/js/stream.js';
import { createPainterController, getPassageMedia, normalizeImageUrl } from '../web/js/painter.js';
import { createContinuityController } from '../web/js/continuity-ui.js';
import { createExtrasController } from '../web/js/extras.js';
import { parseSseEventBlock } from '../web/js/sync.js';
import { createApi } from '../web/js/api.js';
import { storyKey, buildStoryTree, createLibrary } from '../web/js/library.js';
import { openWorldRulesManager } from '../web/js/world-rules-ui.js';
import { createVoiceAudio } from '../web/js/voice-audio.js';
import { expandRequest } from '../shared/lib/gameplay.js';
import { createSpeechWorker } from '../server/relay/voice/worker.mjs';
import { listPresetIds } from '../server/relay/voice/presets.mjs';
import { localOnlyMessages, planSteadyWindow } from '../shared/lib/memory.js';
import {
    installFakeAudioEnv,
    makePcmWav,
    makeSseResponse,
    withMockGlobals,
    makeSessionFlowOptions,
} from './lib/fixtures.mjs';

test('painter studio: painter helper & Try-safe Picture Cards + Lightbox teardown', () => {
    assert.equal(normalizeImageUrl('user/images/N/a.jpg'), '/user/images/N/a.jpg');
    assert.equal(normalizeImageUrl('/api/relay/memory/1/a.jpg'), '/api/relay/memory/1/a.jpg');
    const med = getPassageMedia({ extra: { media: [{ url: 'a.jpg' }, { url: 'b.jpg' }], media_index: 1 } });
    assert.equal(med.current.url, 'b.jpg');
    assert.equal(med.list.length, 2);

    const store = createStore({ storage: null });
    store.beginSession({ avatar: 'A.png', file: 'Main', lines: [{ chat_metadata: { integrity: 'i1', depart: {} } }] });
    let removedSrc = false;
    const fakeImg = { style: {}, removeAttribute: (a) => { if (a === 'src') removedSrc = true; } };
    const fakeLb = {
        hidden: true,
        querySelector: (sel) => sel === '#lbImage' ? fakeImg : null,
    };
    const painter = createPainterController({
        store,
        api: { listImageModels: async () => ({ standard: [], nsfw: [] }), paintCancel: async () => ({}) },
        toast: () => {},
        lightboxEl: fakeLb,
    });
    painter.openLightbox([{ url: 'api/relay/memory/1234567890abcdef/p.jpg', title: 'Pic' }], 0);
    assert.equal(painter.lightboxOpen, true);
    assert.equal(fakeLb.hidden, false);

    painter.clearSession();
    assert.equal(painter.lightboxOpen, false);
    assert.equal(fakeLb.hidden, true);
    assert.equal(removedSrc, true, 'Lightbox must scrub img.src on session clear / Try discard');
});

test('continuity studio: continuity-ui AI Card Writer, Memory Catch-Up, Suggestions & Edit Invalidation', async () => {
    const store = createStore({ storage: null });
    const lines = [{ chat_metadata: { integrity: 'i2', depart: { title: 'Keep', playerName: 'Alex', memories: [], factEdits: [] } } }];
    for (let i = 0; i < 16; i++) {
        lines.push({
            is_user: i % 2 === 1,
            mes: i % 2 === 1
                ? '> You hand the brass key to Clara by the lighthouse.'
                : 'Clara studies the brass key near the lighthouse while rain lashes her oilskin cloak.',
        });
    }
    store.beginSession({ avatar: 'A.png', file: 'Keep', lines });

    let persisted = 0;
    const continuity = createContinuityController({
        store,
        toast: () => {},
        persistStory: async () => { persisted++; },
        persistBook: async () => {},
        runFaithfulHelper: async ({ prompt }) => {
            if (prompt.includes('[[CARD]]')) {
                return '[[CARD]]\nClara is the lighthouse keeper.\n[[NOTES]]\n- Holds the brass key.\n[[LOOKS]]\nWeathered oilskin cloak and storm lantern.\n[[END]]';
            }
            return [
                'Title: The Brass Key at Lantern Point',
                'Memory: Alex gave the brass key to Clara at the lighthouse during a storm.',
                'Keys: Alex, Clara, brass key, lighthouse',
                'Arc: Clara now guards the brass key at the lighthouse.',
                'State: brass key | holder | Clara',
            ].join('\n');
        },
    });

    // Suggested cards should discover Clara
    const sug = continuity.getSuggestedCards();
    assert.ok(sug.some(s => s.name === 'Clara'), 'findStoryNames should suggest Clara');

    // AI Card draft
    const entry = continuity.createEntryForSuggestion('Clara');
    const draft = await continuity.draftCardWithAi(entry, { mode: 'suggest' });
    assert.match(draft.content, /lighthouse keeper/i);
    assert.match(draft.depart_looks, /oilskin cloak/i);

    // Memory catch-up extracts summary & State fact
    assert.ok(continuity.pendingMemoryCount() >= 1);
    const doneCount = await continuity.catchUpMemories({ maxBlocks: 2 });
    assert.equal(doneCount, 1);
    assert.ok(persisted >= 1);
    assert.equal(store.getMeta().memories.length, 1);
    assert.equal(store.getMeta().memories[0].title, 'The Brass Key at Lantern Point');
    assert.equal(store.getMeta().memories[0].changes[0]?.field, 'holder');

    // Editing a passage in that range invalidates the derived memory
    const invalidated = continuity.invalidateOnEdit(2, false);
    assert.equal(invalidated, true);
    assert.equal(store.getMeta().memories[0].dirty, true);
});

test('debug report: extras Scrubbed Debug Report never leaks story text, titles, names, or drafts', async () => {
    const CANARY_TITLE = 'CANARY_SECRET_TITLE_991';
    const CANARY_FILE = 'CANARY_SECRET_FILE_992';
    const CANARY_PROSE = 'CANARY_SECRET_PROSE_993';
    const CANARY_DRAFT = 'CANARY_SECRET_DRAFT_994';

    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: CANARY_FILE,
        tryId: 'try-canary',
        lines: [
            { chat_metadata: { integrity: 'i3', depart: { title: CANARY_TITLE } } },
            { is_user: false, mes: CANARY_PROSE },
        ],
    });
    store.state.draftText = CANARY_DRAFT;

    // Minimal global window/document stubs for Node test environment
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = { innerWidth: 402, innerHeight: 812, visualViewport: { width: 402, height: 812, offsetTop: 0, scale: 1 } };
    globalThis.document = { hidden: false, addEventListener: () => {} };
    try {
        let modalSeen = null;
        const extras = createExtrasController({
            store,
            api: {
                relayHealth: async () => ({ ok: true, version: 5, frontDoor: { listening: true }, painterAvailable: true, triesInMemory: 1 }),
                paintPing: async () => ({ available: true, problems: [] }),
                checkGate: async () => null,
                chatStamp: async () => { throw new Error('Should NEVER poll chat-stamp during a Try'); },
            },
            toast: () => {},
            openModal: (m) => { modalSeen = m; },
            closeModal: () => {},
        });

        extras.reportEvent('voice', 'voice_ready');
        extras.reportEvent('bad secret prose', CANARY_PROSE);
        const report = await extras.buildScrubbedReport();
        const serialized = JSON.stringify(report);
        for (const canary of [CANARY_TITLE, CANARY_FILE, CANARY_PROSE, CANARY_DRAFT]) {
            assert.equal(serialized.includes(canary), false, `Debug report leaked canary: ${canary}`);
        }
        assert.equal(report.session.kind, 'try');
        assert.equal(report.events.some(e => e.code === 'voice_ready'), true);
        assert.equal(report.events.some(e => e.code === CANARY_PROSE), false);

        // Multi-device sync MUST skip Tries
        assert.equal(await extras.checkSyncNow(), false);

        // Share modal inside Try MUST warn user about exporting outside memory
        extras.openShareModal();
        assert.match(modalSeen.bodyHtml, /Try notice/i);
        extras.destroy();
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
    }
});

test('voice discovery: speech worker & presets discover isolated TTS install and references.json cleanly', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-tts-fixture-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Missing TTS root reports unavailable cleanly
    const missing = createSpeechWorker(() => false, { root: path.join(tmp, 'no-such-tts'), backend: 'mlx' });
    assert.equal(missing.available(), false);

    // 2. Valid isolated TTS root (venv python + model/base safetensors) reports available on any OS
    const fakeTts = path.join(tmp, 'tts-root');
    const fakePy = venvPythonPath(path.join(fakeTts, 'venv'));
    fs.mkdirSync(path.dirname(fakePy), { recursive: true });
    fs.mkdirSync(path.join(fakeTts, 'model'), { recursive: true });
    fs.mkdirSync(path.join(fakeTts, 'base'), { recursive: true });
    fs.writeFileSync(fakePy, '');
    fs.writeFileSync(path.join(fakeTts, 'model', 'model.safetensors'), 'stub');
    fs.writeFileSync(path.join(fakeTts, 'base', 'model.safetensors'), 'stub');
    const present = createSpeechWorker(() => false, { root: fakeTts, backend: 'mlx' });
    assert.equal(present.available(), true);

    // 3. Isolated voice presets directory loads approved voice references cleanly
    const fakePresets = path.join(tmp, 'voice-presets');
    fs.mkdirSync(fakePresets, { recursive: true });
    const wav = makePcmWav({ frames: 12000, fillByte: 0x22 });
    const wavName = 'harbor-hero.wav';
    fs.writeFileSync(path.join(fakePresets, wavName), wav);
    fs.writeFileSync(path.join(fakePresets, 'references.json'), JSON.stringify({
        Hero: {
            id: 'Hero',
            solo: {
                audio: wavName,
                spokenTranscript: 'Hold the lantern steady against the wind.',
                sha256: crypto.createHash('sha256').update(wav).digest('hex'),
            },
        },
    }));
    const list = listPresetIds(fakePresets);
    assert.deepEqual(list, ['Hero']);
});

test('frontend hardening: normalizeImageUrl blocks external/protocol-relative URLs, canonical settings & portraits hydrate', () => {
    // 1. Strict image URL allowlist
    assert.equal(normalizeImageUrl('//evil.example/pixel.png'), '');
    assert.equal(normalizeImageUrl('https://evil.example/pixel.png'), '');
    assert.equal(normalizeImageUrl('/manifest.json'), '');

    // 2. Canonical settings.json key hydration & round-trip preservation without clobbering pictureCards
    const store = createStore({ storage: null });
    const savedAdv = {
        fontScale: 1.18,
        memoryEnabled: false,
        syncEnabled: false,
        revealMode: 'words',
        paintStyle: 'painterly',
        paintSteps: 8,
        paintStandardModel: 'flux-2-klein-4b',
        paintNsfwModel: 'custom-mature-model',
        pictureCards: [{ id: 'p1', name: 'Lantern' }],
    };
    store.state.rawSettings = structuredClone(savedAdv);
    store.hydrateSettings(savedAdv);
    assert.equal('pictureCards' in store.state.settings, false, 'pictureCards must NOT be copied into flat store.state.settings');
    assert.equal(store.state.settings.fontScale, 1.18);
    assert.equal(store.state.settings.memoryEnabled, false);
    assert.equal(store.state.settings.syncEnabled, false);
    assert.equal(store.state.settings.revealMode, 'words');
    assert.equal(store.state.settings.paintStyle, 'painterly');
    assert.equal(store.state.settings.paintSteps, 8);
    assert.equal(store.state.settings.paintStandardModel, 'flux-2-klein-4b');
    assert.equal(store.state.settings.paintNsfwModel, 'custom-mature-model');

    store.updateSetting('paintSteps', 9);
    const merged = store.exportMergedSettings();
    assert.equal(merged.paintSteps, 9);
    assert.equal(merged.pictureSteps, undefined, 'Canonical settings must not emit dead alias keys');
    assert.equal(merged.extension_settings, undefined, 'Canonical settings must be flat JSON');
    assert.equal(merged.pictureCards.length, 1);

    // 3. Single-source Story Card depart_portrait + player portrait lookup
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Harbour',
        book: 'Chat Book Harbour',
        lines: [{
            chat_metadata: {
                depart: {
                    portraits: {
                        player: { url: 'user/images/Narrator/traveler.jpg' },
                    },
                },
            },
        }],
    });
    const painter = createPainterController({ store, api: {}, toast: () => {} });
    assert.equal(painter.getCardPortrait({ uid: 7 }), null);
    assert.equal(painter.getCardPortrait({ uid: 8, depart_portrait: { url: 'user/images/Narrator/bram.jpg' } })?.url, 'user/images/Narrator/bram.jpg');
    assert.equal(painter.getPlayerPortrait()?.url, 'user/images/Narrator/traveler.jpg');
});

test('frontend reliability: localOnlyMessages array keys, planSteadyWindow integer jump, and painter.hideUi() preserves active job', async () => {
    // 1. localOnlyMessages expects [{ d, u, s }] array (sync-conflict regression)
    const serverKeys = [
        { d: '2026-12-19T01:00:00Z', u: false, s: 1 },
        { d: '2026-12-19T01:01:00Z', u: true, s: 1 },
    ];
    const localMsgs = [
        { send_date: '2026-12-19T01:00:00Z', is_user: false, swipes: ['a'] },
        { send_date: '2026-12-19T01:01:00Z', is_user: true },
        { send_date: '2026-12-19T01:02:00Z', is_user: false, mes: 'Local unsynced turn!' },
    ];
    const extra = localOnlyMessages(localMsgs, serverKeys);
    assert.equal(extra.length, 1);
    assert.equal(extra[0].mes, 'Local unsynced turn!');

    // 2. planSteadyWindow returns integer nextStart when projected > budget (with > STEADY_MIN_MESSAGES)
    const sized = Array.from({ length: 30 }, (_, idx) => ({ index: idx, tokens: 300 }));
    const nextStart = planSteadyWindow({ start: 0, messages: sized, projected: 9000, budget: 8000, baseBudget: 7000 });
    assert.ok(Number.isInteger(nextStart) && nextStart > 0, `expected positive integer nextStart, got ${nextStart}`);

    // 3. painter.hideUi() hides lightbox without clearing active painting session
    const lightboxEl = { hidden: false, querySelector: () => null, addEventListener: () => {} };
    const bannerEl = { hidden: false };
    const store = createStore({ storage: null });
    store.beginSession({ avatar: 'A.png', file: 'S1', lines: [{ chat_metadata: {} }] });
    const painter = createPainterController({ store, api: {}, toast: () => {}, lightboxEl, bannerEl });
    painter.openLightbox([{ url: 'user/images/A/pic.jpg', title: 'Pic' }], 0);
    assert.equal(lightboxEl.hidden, false);
    painter.hideUi();
    assert.equal(lightboxEl.hidden, true, 'hideUi() must hide lightbox on app switch / lock');

    // 4. expandRequest supports Direct and Story drafts cleanly (and skips See)
    const msgs = [{ is_user: false, mes: 'The hearing room falls quiet.' }];
    const dirReq = expandRequest(msgs, 'direct', 'Focus on Senator Vance reacting sharply');
    assert.ok(dirReq && dirReq.prompt.includes('stage direction'));
    const storyReq = expandRequest(msgs, 'story', 'A courier slips an envelope under the door');
    assert.ok(storyReq && storyReq.prompt.includes('story beat'));
    assert.equal(expandRequest(msgs, 'see', 'A sunlit corridor'), null);
});

test('spoken-voices.js: iOS audioSession switches to playback before AudioContext, streams PCM + WAV, stops node on skip, and resets to auto', async () => {
    const audioEnv = installFakeAudioEnv({ initialState: 'suspended', autoEndMs: 15, withAudioSession: true });
    const { events, sessionHistory, playedBuffers, stoppedNodes } = audioEnv;

    try {
        // Non-zero 16-bit PCM chunk (0.75 amplitude)
        const pcmBytes = Buffer.alloc(4800 * 2);
        for (let i = 0; i < 4800; i++) pcmBytes.writeInt16LE(Math.round(0.75 * 32767 * Math.sin(i / 20)), i * 2);
        const pcmU8 = new Uint8Array(pcmBytes);
        const wavB64 = Buffer.alloc(6000, 0x33).toString('base64');

        const owner = { avatar: 'A.png', file: 'S1', tryId: '', integrity: 'i1' };
        const msg = { mes: 'Hello there. "Watch out!" Pip squeaks. "And hurry!"' };
        const playbackStates = [];

        let spoken;
        let skipTriggered = false;
        spoken = createVoiceAudio({
            current: () => owner,
            same: (o) => o === owner,
            message: (idx) => (idx === 0 ? msg : null),
            flush: async () => {},
            createCard: async () => ({}),
            notify: () => {},
            confirm: async () => true,
            initialRate: 1.1,
            onPlaybackChange: (info) => {
                if (info) playbackStates.push(`${info.status}:${info.label}:${info.partIndex + 1}/${info.totalParts}`);
                // Trigger skipNext() while part 2 (Pip) is actively playing
                if (!skipTriggered && info?.status === 'playing' && info.partIndex === 1) {
                    skipTriggered = true;
                    setTimeout(() => spoken.skipNext(), 5);
                }
            },
            request: async (_owner, fields, _signal, push) => {
                if (fields.action === 'plan') {
                    return {
                        token: 'tok-1',
                        count: 3,
                        hasPlayer: false,
                        joins: ['reply', 'reply'],
                        parts: [
                            { kind: 'narrator', label: 'Narrator' },
                            { kind: 'character', label: 'Pip', speakerId: 'sp-pip' },
                            { kind: 'character', label: 'Pip', speakerId: 'sp-pip' },
                        ],
                        casting: 'assigned',
                    };
                }
                if (fields.action === 'speak' && fields.part === 0 && push) {
                    await push(pcmU8);
                    return { tail: pcmU8 };
                }
                return { wav: wavB64 };
            },
        });

        await spoken.read(0, true);

        // 1. audioSession switched to 'playback' BEFORE AudioContext was constructed
        assert.equal(events[0], 'session:playback', `expected audioSession='playback' first, got ${events.join(', ')}`);
        assert.equal(events[1], 'ctx:new:playback', `expected AudioContext constructed under playback session, got ${events.join(', ')}`);
        // 2. Natural completion reset audioSession cleanly back to 'auto'
        assert.equal(audioEnv.sessionType, 'auto', 'audioSession should reset to auto after playback completes');
        assert.deepEqual(sessionHistory, ['playback', 'auto']);
        // 3. Progressive PCM (chunk + tail) + WAV parts decoded non-zero audio connected to destination at 1.1x
        assert.equal(playedBuffers.length, 4, `expected 2 PCM + 2 WAV nodes, got ${playedBuffers.length}`);
        assert.ok(playedBuffers.every(b => b.connected && b.peak > 0.4 && Math.abs(b.rate - 1.1) < 0.001));
        // 4. skipNext() explicitly stopped the active WAV node for part 2 and continued cleanly to part 3
        assert.ok(stoppedNodes.length >= 1, 'skipNext() must call node.stop() on active WAV node');
        assert.ok(playbackStates.some(s => s === 'playing:Narrator:1/3'));
        assert.ok(playbackStates.some(s => s === 'playing:Pip:2/3'));
        assert.ok(playbackStates.some(s => s === 'playing:Pip:3/3'));
    } finally {
        audioEnv.restore();
    }
});

test('relay & voice regressions: X-Relay-Job adoption + SSE EOF drain, spoken-voices Skip aborts fetch, and embedded-quote isSayLine', async () => {
    // 1. streamRelayTurn adopts X-Relay-Job header via onJobId & drains trailing bytes past [DONE]
    const sseWithTrail = 'data: {"choices":[{"text":"Lantern."}]}\n\ndata: [DONE]\n\n   \n';
    const trailBytes = new TextEncoder().encode(sseWithTrail);
    let adoptedId = null, ackedId = null, ackedLen = 0;
    const res = await streamRelayTurn({
        api: {
            async startTurn() {
                return new Response(new ReadableStream({
                    start(ctrl) { ctrl.enqueue(trailBytes); ctrl.close(); },
                }), { status: 200, headers: { 'X-Relay-Job': 'adopted-job-99' } });
            },
            async statusTurn() { return { state: 'done', bytes: trailBytes.length }; },
            async ackTurn(id, received) { ackedId = id; ackedLen = received; },
        },
        id: 'orig-id', avatar: 'a', chat: 'c', params: {},
        onJobId(id) { adoptedId = id; },
    });
    assert.equal(adoptedId, 'adopted-job-99', 'Must adopt X-Relay-Job via onJobId');
    assert.equal(res.relayJobId, 'adopted-job-99');
    assert.equal(ackedId, 'adopted-job-99');
    assert.equal(ackedLen, trailBytes.length, 'Must drain SSE response to EOF so ackTurn gets exact total bytes');

    // 2. spoken-voices skipNext() aborts in-flight /voices speak request immediately
    const audioEnv = installFakeAudioEnv({ initialState: 'running', withAudioSession: false });
    let speakAborted = false;
    try {
        const owner = { avatar: 'a', chat: 'c', file: 'c', tryId: '', integrity: 'i1' };
        const voices = createVoiceAudio({
            current: () => owner,
            same: (o) => o === owner,
            message: () => ({ mes: 'First sentence. Second sentence.' }),
            flush: async () => {},
            createCard: async () => ({}),
            notify: () => {},
            confirm: async () => true,
            request: async (_owner, fields, signal) => {
                if (fields.action === 'plan') {
                    return {
                        token: 'tok-skip', count: 2, hasPlayer: false, joins: ['reply'],
                        parts: [{ kind: 'narrator', label: 'Narrator' }, { kind: 'narrator', label: 'Narrator' }],
                    };
                }
                return new Promise((_resolve, reject) => {
                    if (fields.part === 0) {
                        signal?.addEventListener('abort', () => {
                            speakAborted = true;
                            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                        }, { once: true });
                    } else {
                        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                    }
                });
            },
        });
        const spoken = voices.read(0, true);
        await new Promise(r => setTimeout(r, 25));
        voices.skipNext();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(speakAborted, true, 'skipNext() must abort in-flight /voices speak request immediately');
        voices.stop();
        await spoken.catch(() => {});
    } finally {
        audioEnv.restore();
    }
});

test('auto-read regression: auto-read skipNext() while fetching continues to next part cleanly', async () => {
    const playedTags = [];
    const audioEnv = installFakeAudioEnv({
        initialState: 'running',
        withAudioSession: false,
        autoEndMs: 5,
        decodeAudioData: async (ab) => ({ duration: 0.01, length: 120, sampleRate: 24000, tag: new Uint8Array(ab)[0], getChannelData: () => new Float32Array(120) }),
        onStart: (node) => { if (node.buffer?.tag) playedTags.push(node.buffer.tag); },
    });
    try {
        const owner = { avatar: 'a', chat: 'c', file: 'c', tryId: '', integrity: 'i1' };
        let voices;
        let part1FetchStarted = false;
        voices = createVoiceAudio({
            current: () => owner,
            same: (o) => o === owner,
            message: () => ({ mes: 'Part zero. Part one. Part two.' }),
            flush: async () => {},
            createCard: async () => ({}),
            notify: () => {},
            confirm: async () => true,
            request: async (_owner, fields, signal) => {
                if (fields.action === 'plan') {
                    return {
                        token: 'tok-r3', count: 3, hasPlayer: false, joins: ['reply', 'reply'],
                        parts: [
                            { kind: 'narrator', label: 'Narrator' },
                            { kind: 'narrator', label: 'Narrator' },
                            { kind: 'narrator', label: 'Narrator' },
                        ],
                    };
                }
                if (fields.part === 0) return { wav: Buffer.from([10, 0, 0, 0]).toString('base64') };
                if (fields.part === 1) {
                    part1FetchStarted = true;
                    return new Promise((_resolve, reject) => {
                        signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
                    });
                }
                return { wav: Buffer.from([30, 0, 0, 0]).toString('base64') };
            },
        });
        const reading = voices.read(0, false);
        for (let i = 0; i < 40 && !part1FetchStarted; i++) await new Promise(r => setTimeout(r, 10));
        assert.equal(part1FetchStarted, true);
        await new Promise(r => setTimeout(r, 25));
        voices.skipNext();
        await reading;
        assert.deepEqual(playedTags, [10, 30], 'Skipping part 1 while fetching must still fetch and play part 2');
    } finally {
        audioEnv.restore();
    }
});

test('voice-audio lifecycle: suspends on stop before auto session, rebuilds under playback on next tap, bounces Auto-Read, and self-heals stalled audio clock', async () => {
    const wavB64 = Buffer.alloc(4096, 0x22).toString('base64');
    const owner = { avatar: 'A.png', file: 'S1', tryId: '', integrity: 'i1' };
    const reqHandler = async (_owner, fields) => {
        if (fields.action === 'plan') {
            return { token: 'tok-lc', count: 1, hasPlayer: false, joins: [], parts: [{ kind: 'narrator', label: 'Narrator' }] };
        }
        return { wav: wavB64 };
    };

    // 1. Stop suspends context before switching audioSession -> 'auto'; next manual read rebuilds context under 'playback'
    const env1 = installFakeAudioEnv({ initialState: 'running', autoEndMs: 10, withAudioSession: true });
    try {
        const spoken = createVoiceAudio({
            current: () => owner, same: (o) => o === owner,
            message: () => ({ mes: 'Hello world.' }), request: reqHandler,
        });
        await spoken.read(0, true);
        const suspIdx = env1.events.lastIndexOf('ctx:suspend');
        const autoIdx = env1.events.lastIndexOf('session:auto');
        assert.ok(suspIdx > -1 && autoIdx > suspIdx, `stop() must suspend context before audioSession='auto': ${env1.events.join(', ')}`);

        env1.events.length = 0;
        await spoken.read(0, true);
        assert.equal(env1.events[0], 'session:playback', `next manual tap must set playback first: ${env1.events.join(', ')}`);
        assert.ok(env1.events.includes('ctx:close'), 'next manual tap must close stale auto-session context');
        assert.ok(env1.events.includes('ctx:new:playback'), 'next manual tap must construct fresh context under playback');
    } finally {
        env1.restore();
    }

    // 2. Auto-Read (non-gesture) after stop/re-entry preserves context and bounces suspend -> resume under playback
    const env2 = installFakeAudioEnv({ initialState: 'running', autoEndMs: 10, withAudioSession: true });
    try {
        const spoken = createVoiceAudio({
            current: () => owner, same: (o) => o === owner,
            message: () => ({ mes: 'Second turn.' }), request: reqHandler,
        });
        spoken.setSessionMode('full');
        await spoken.read(0, false); // finishes and suspends + resets session to 'auto'
        env2.events.length = 0;
        await spoken.read(0, false); // non-gesture Auto-Read turn 2
        assert.equal(env2.events.includes('ctx:close'), false, 'non-gesture Auto-Read must preserve gesture-unlocked AudioContext');
        assert.ok(env2.events.includes('ctx:resume'), `Auto-Read turn 2 must resume AudioContext: ${env2.events.join(', ')}`);
    } finally {
        env2.restore();
    }

    // 3. Stalled OS audio clock (state === 'running' while currentTime stays at 0 > 250ms) triggers automatic suspend -> resume kick
    const env3 = installFakeAudioEnv({ initialState: 'running', autoEndMs: 360, withAudioSession: true });
    try {
        const spoken = createVoiceAudio({
            current: () => owner, same: (o) => o === owner,
            message: () => ({ mes: 'Long line on stalled sink.' }), request: reqHandler,
        });
        await spoken.read(0, true);
        // Before final stop() suspend, watchdog must have kicked suspend -> resume while playing
        const firstSusp = env3.events.indexOf('ctx:suspend');
        const resumeAfterSusp = env3.events.indexOf('ctx:resume', firstSusp + 1);
        assert.ok(firstSusp > -1 && resumeAfterSusp > firstSusp, `stalled clock must auto-kick suspend -> resume: ${env3.events.join(', ')}`);
    } finally {
        env3.restore();
    }
});

test('abort & painter regressions: streamRelayTurn abort during catchUpFromRelay never calls ackTurn, and painter never deletes live image on 409 conflict', async () => {
    const partial = new TextEncoder().encode('data: {"choices":[{"text":"Part"}]}\n\n');

    // 1. Aborting during catchUpFromRelay statusTurn or streamTurn rejects with AbortError and never acks Relay
    for (const stage of ['status', 'stream']) {
        const ac = new AbortController();
        let acked = false;
        await assert.rejects(
            () => streamRelayTurn({
                api: {
                    async startTurn() { return makeSseResponse(partial); },
                    async statusTurn() {
                        if (stage === 'status') {
                            ac.abort();
                            throw new DOMException('Aborted', 'AbortError');
                        }
                        return { state: 'running', bytes: partial.length + 30 };
                    },
                    async streamTurn() {
                        ac.abort();
                        throw new DOMException('Aborted', 'AbortError');
                    },
                    async ackTurn() { acked = true; },
                },
                id: `r9-cu-${stage}`, avatar: 'a', chat: 'c', params: {},
                signal: ac.signal,
                delayMs: () => 0,
            }),
            (err) => err?.name === 'AbortError',
        );
        assert.equal(acked, false, `streamRelayTurn abort during catchUp ${stage} must never call ackTurn`);
    }

    // 2. Painter deletePassageImage must NOT delete live image on disk on 409 conflict OR story switch during queued persist
    await withMockGlobals({ confirm: () => true }, async () => {
        for (const scenario of ['conflict', 'switch']) {
            const store = createStore();
            store.beginSession({
                avatar: 'Narrator.png',
                file: 'StoryA',
                lines: [
                    { chat_metadata: { depart: {} } },
                    { is_user: false, mes: 'A lantern glows.', extra: { media: [{ url: '/user/images/Narrator/live.jpg' }], media_index: 0 } },
                ],
            });
            let deletedUrl = '';
            const toasts = [];
            const painter = createPainterController({
                store,
                api: { async deleteImage({ path: p }) { deletedUrl = p; } },
                toast: (m, k) => toasts.push({ m, k }),
                openModal: () => {},
                persistStory: async () => {
                    if (scenario === 'conflict') return { stamp: 'new-stamp', conflicted: true };
                    store.beginSession({ avatar: 'Narrator.png', file: 'StoryB', lines: [{ chat_metadata: { depart: {} } }] });
                    return undefined;
                },
                persistBook: async () => {},
                persistSettings: async () => {},
                runFaithfulHelper: async () => '',
                onRender: () => {},
            });
            await painter.deletePassageImage(0, 0);
            assert.equal(deletedUrl, '', `Must not delete disk image on ${scenario}`);
            if (scenario === 'switch') assert.equal(toasts.length, 0, 'Must not toast Picture deleted on newly opened story');
        }
    });
});

test('modular World Rules UI: generic withoutAbsent, data-driven matchDetailTriggers, and createNewStory World Pack starterCards seeding', async () => {
    const { withoutAbsent, matchDetailTriggers } = await import('../shared/lib/pictures.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');

    assert.equal(withoutAbsent('Thrandir and the elves cross the stone bridge; no other companions follow.'), 'Thrandir and the elves cross the stone bridge.');
    assert.deepEqual(matchDetailTriggers('His ears droop downward.', []), []);
    assert.deepEqual(
        matchDetailTriggers('Frodo draws his sword; Sting glows in the dark tunnel.', [{ pattern: '\\bsting\\s+glows?\\b', hint: 'short Elven blade glowing pale blue' }]),
        ['short Elven blade glowing pale blue'],
    );

    const store = createStore();
    store.state.characters = [{ avatar: 'Depart Narrator.png', name: 'Depart Narrator' }];
    let savedBook = null, savedStory = null;
    const flow = createSessionFlow(makeSessionFlowOptions({
        store,
        api: {
            listStories: async () => ({ characters: store.state.characters, stories: [], tries: [] }),
            saveBook: async (p) => { savedBook = p; return { stamp: 'b1' }; },
            saveStory: async (p) => { savedStory = p; return { stamp: 's1' }; },
            loadStory: async ({ file }) => ({ lines: savedStory.lines, stamp: 's1', file }),
            loadBook: async () => ({ data: savedBook.data, rev: 1, stamp: 'b1' }),
            checkPendingTurn: async () => ({ pending: null }),
        },
        turnRunner: { runGeneration: async () => {} },
    }));

    await flow.createNewStory({
        title: 'Road to Rivendell', playerName: 'Strider', essentials: 'Ranger.', opening: 'Rain drums.',
        worldRules: {
            enabled: true, id: 'eriador-pack', name: 'Eriador Pack', narrator: { pitch: 'low', seed: 7777 },
            scenarios: [{ id: 'bree', title: 'Night in Bree', opening: 'Rain...' }],
            starterCards: [
                { comment: 'Barliman Butterbur', depart_type: 'character', key: ['Barliman'], content: 'Innkeeper.', depart_looks: 'white apron' },
                { comment: 'Weathertop', depart_type: 'location', key: ['Weathertop'], content: 'Watchtower.', constant: true },
            ],
        },
    });
    const seeded = Object.values(savedBook.data.entries);
    assert.equal(seeded.length, 2);
    assert.equal(seeded[0].depart_looks, 'white apron');
    assert.equal(seeded[1].constant, true);
    const embedded = savedStory.lines[0].chat_metadata.depart.worldRules;
    assert.equal(embedded.narrator.seed, 7777);
    assert.equal(embedded.scenarios, undefined);
    assert.equal(embedded.starterCards, undefined);
});

test('per-story extraBooks UI: getAllBookEntries merges Chat Book + attached books, transactBookEntry saves to owning book, and Try blocks attached book writes', async () => {
    const { createPersistenceController, transactBookEntry } = await import('../web/js/persistence.js');

    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'MainStory',
        book: 'Chat Book MainStory',
        bookStamp: 'st-main',
        bookData: { entries: { 0: { uid: 0, comment: 'Elena', content: 'Navigator.' } } },
        lines: [{ chat_metadata: { depart: { title: 'MainStory', extraBooks: ['Shared Lore'] } } }],
    });
    store.state.session.extraBooksData.set('Shared Lore', {
        stamp: 'st-shared-1',
        data: { entries: { 1: { uid: 1, comment: 'Warden Bram', content: 'Lighthouse keeper.' } } },
    });

    const all = store.getAllBookEntries();
    assert.equal(all.length, 2);
    assert.equal(all.find(r => r.entry.comment === 'Elena')?.book, '');
    assert.equal(all.find(r => r.entry.comment === 'Warden Bram')?.book, 'Shared Lore');

    const savedBooks = [];
    const persistence = createPersistenceController({
        store,
        api: {
            async saveBook({ name, data, expectedStamp }) {
                savedBooks.push({ name, data: structuredClone(data), expectedStamp });
                return { stamp: 'st-shared-2' };
            },
        },
    });

    const res = await transactBookEntry(store, persistence.persistCurrentBook, 1, (entries) => {
        entries[1] = { ...entries[1], content: 'Updated lighthouse keeper.' };
    }, { bookName: 'Shared Lore' });
    assert.equal(res.status, 'saved');
    assert.equal(savedBooks.length, 1);
    assert.equal(savedBooks[0].name, 'Shared Lore');
    assert.equal(savedBooks[0].expectedStamp, 'st-shared-1');
    assert.equal(store.state.session.extraBooksData.get('Shared Lore').stamp, 'st-shared-2');

    // Inside a Try, writes to an external attached book MUST be rejected without hitting api.saveBook
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Depart Try 1111',
        tryId: 'try-1',
        book: 'Chat Book Depart Try 1111',
        lines: [{ chat_metadata: { depart: { tryId: 'try-1', extraBooks: ['Shared Lore'] } } }],
    });
    store.state.session.extraBooksData.set('Shared Lore', {
        stamp: 'st-shared-2',
        data: { entries: { 1: { uid: 1, comment: 'Warden Bram', content: 'Lighthouse keeper.' } } },
    });
    const blocked = await transactBookEntry(store, persistence.persistCurrentBook, 1, (entries) => {
        entries[1] = { ...entries[1], content: 'Try mutation must roll back' };
    }, { bookName: 'Shared Lore' });
    assert.equal(blocked.status, 'error');
    assert.equal(savedBooks.length, 1, 'Try must never save external attached book to disk');
    assert.equal(store.state.session.extraBooksData.get('Shared Lore').data.entries[1].content, 'Lighthouse keeper.');
});

test('Painter single-source store.state.painting notifies subscribers during paintPortrait and clears on finish', async () => {
    const store = createStore();
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'MainStory',
        book: 'Chat Book MainStory',
        bookStamp: 'st-1',
        bookData: { entries: { 0: { uid: 0, comment: 'Elena', depart_type: 'character', depart_looks: 'Tall navigator in wool coat.' } } },
        lines: [{ chat_metadata: { depart: { title: 'MainStory' } } }],
    });

    const events = [];
    store.subscribe((state, topic) => {
        if (topic === 'painting') events.push(state.painting ? { ...state.painting } : null);
    });

    let pollCount = 0;
    const bannerEl = { hidden: true };
    const bannerTextEl = { textContent: '' };
    const painter = createPainterController({
        store,
        api: {
            async paintStart() { return { job: 'job-p1' }; },
            async paintStatus() {
                pollCount++;
                if (pollCount === 1) return { phase: 'painting', etaSeconds: 12 };
                return { phase: 'done', endedAt: Date.now(), results: [{ url: 'user/images/Narrator/depart-1.jpg', seed: 7 }] };
            },
            async paintCancel() {},
            async deleteImage() {},
        },
        toast: () => {},
        bannerEl,
        bannerTextEl,
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async () => '',
        persistStory: async () => ({ stamp: 's1' }),
        persistBook: async () => ({ stamp: 'st-2' }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });

    let updated = 0;
    await painter.paintPortrait(0, () => { updated++; });
    assert.equal(updated, 1);
    assert.equal(store.state.painting, null, 'store.state.painting must clear to null after portrait finishes');
    assert.equal(bannerEl.hidden, true);
    assert.ok(events.some(e => e && e.phase === 'queued' && e.kind === 'portrait' && e.text.includes('Elena portrait')));
    assert.ok(events.some(e => e && e.phase === 'painting' && e.etaSeconds === 12 && e.text.includes('~12s')));
    assert.equal(events.at(-1), null);
});

test('AI Settings: modular Qwen4 prompt & sampling profile selector updates store and standard skips native template', async () => {
    const { QWEN4_PROFILES } = await import('../shared/prompt-presets.mjs');
    const { renderPromptTurns } = await import('../shared/lib/model-capabilities.js');
    const { renderAiTab } = await import('../web/js/tools-ai.js');

    assert.deepEqual(Object.keys(QWEN4_PROFILES), ['default', 'moderate', 'official', 'standard']);

    const store = createStore({ storage: null });
    let saved = 0;
    let changeHandler = null;
    const bodyEl = {
        innerHTML: '',
        querySelector(sel) {
            if (sel === '#aiQwen4Profile') return { addEventListener: (ev, fn) => { if (ev === 'change') changeHandler = fn; } };
            if (sel === '#voiceSettingsSlot' || sel === '#displaySettingsSlot') return { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
            return { addEventListener: () => {}, disabled: false };
        },
        querySelectorAll() { return []; },
    };

    // Non-Qwen4 models omit the Qwen4 profile dropdown; Qwen4 models surface it
    store.state.models.current = 'Glistening-Gem-31B-v2.2';
    renderAiTab({
        bodyEl, store, toast: () => {}, voices: { mountSettings: () => {} },
        painter: { imageModels: { checked: true, available: false, standard: [], nsfw: [] } },
        onSaveSettings: async () => { saved++; }, state: { aiRulesDraft: null },
    });
    assert.equal(bodyEl.innerHTML.includes('id="aiQwen4Profile"'), false);
    assert.match(bodyEl.innerHTML, /\/help\?step=painting#setup/);

    store.state.models.current = 'Qwen4-35B-A3B';
    renderAiTab({
        bodyEl,
        store,
        toast: () => {},
        voices: { mountSettings: () => {} },
        painter: { imageModels: { checked: true, available: true, standard: [], nsfw: [] } },
        onSaveSettings: async () => { saved++; },
        state: { aiRulesDraft: null },
    });

    assert.match(bodyEl.innerHTML, /id="aiQwen4Profile"/);
    assert.match(bodyEl.innerHTML, /Standard ChatML/);
    assert.ok(typeof changeHandler === 'function', '#aiQwen4Profile change listener must be wired');
    await changeHandler({ target: { value: 'moderate' } });
    assert.equal(store.activeSettings().qwen4Profile, 'moderate');
    assert.equal(saved, 1);

    const caps = { promptFormat: 'qwen4', thinkingStyle: 'think' };
    const ir = { turns: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Hi' }], tailText: '', tailRole: 'assistant' };
    const nativeOut = renderPromptTurns(ir, caps, { skipThinking: true, qwen4Profile: 'default' });
    const stdOut = renderPromptTurns(ir, caps, { skipThinking: true, qwen4Profile: 'standard' });
    assert.ok(nativeOut.prompt.includes('Reasoning effort is set to off.'), 'default profile must apply native Qwen4 header');
    assert.ok(!stdOut.prompt.includes('Reasoning effort is set to off.'), 'standard profile must bypass native Qwen4 header');
});

test('Gate-safe /api/events SSE client, BroadcastChannel sync, and scrubbed kvTelemetry in extras.js', async () => {
    // 1. parseSseEventBlock handles comments, event/data pairs, and malformed JSON safely
    assert.equal(parseSseEventBlock(': keepalive'), null);
    assert.deepEqual(
        parseSseEventBlock('event: model-changed\ndata: {"type":"model-changed","seq":3,"at":100}'),
        { type: 'model-changed', seq: 3, at: 100 },
    );
    assert.deepEqual(parseSseEventBlock('event: story-saved\ndata: not-json'), { type: 'story-saved' });

    // 2. api.openEvents uses rawFetch (never X-Depart-Try even in a Try) and retries cleanly after Gate 401 unlock
    const reqLog = [];
    let gateLocked = true;
    let unlocks = 0;
    const api = createApi({
        isTryActive: () => true,
        onLocked: async () => { unlocks++; },
        fetchImpl: async (url, opts) => {
            reqLog.push({ url, headers: opts.headers || {} });
            if (gateLocked) {
                gateLocked = false;
                return new Response('{}', { status: 401, headers: { 'X-Depart-Gate': 'locked' } });
            }
            return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        },
    });
    const evRes = await api.openEvents(new AbortController().signal);
    assert.equal(evRes.status, 200);
    assert.equal(unlocks, 1, 'openEvents must route 401 Gate lock through onLocked');
    assert.equal(reqLog[0].url, '/api/events');
    assert.equal(reqLog[0].headers['X-Depart-Try'], undefined, 'openEvents must NEVER attach X-Depart-Try');

    // 3. Live ReadableStream SSE handling, visibilitychange close/reconnect, BroadcastChannel sync, and kvTelemetry scrubbing
    const docListeners = new Map();
    const winListeners = new Map();
    const fakeDoc = {
        hidden: false,
        addEventListener: (k, fn) => docListeners.set(k, fn),
        removeEventListener: (k) => docListeners.delete(k),
    };
    const fakeWin = {
        innerWidth: 402, innerHeight: 812,
        visualViewport: { width: 402, height: 812, offsetTop: 0, scale: 1 },
        addEventListener: (k, fn) => winListeners.set(k, fn),
        removeEventListener: (k) => winListeners.delete(k),
    };
    await withMockGlobals({ document: fakeDoc, window: fakeWin }, async () => {
        const store = createStore({ storage: null });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'MainStory',
            stamp: 'st-1',
            bookStamp: 'bk-1',
            lines: [{ chat_metadata: { integrity: 'i1', depart: { title: 'MainStory' } } }],
        });

        let openCount = 0;
        let lastSignal = null;
        let streamCtrl = null;
        const sentBc = [];
        let bcHandler = null;
        const fakeBc = {
            addEventListener: (k, fn) => { if (k === 'message') bcHandler = fn; },
            removeEventListener: () => { bcHandler = null; },
            postMessage: (msg) => sentBc.push(msg),
            close() {},
        };

        let modelChanged = 0;
        let bookChanged = 0;
        let settingsChanged = 0;
        let reloaded = 0;
        let chatStampCalls = 0;

        const extras = createExtrasController({
            store,
            api: {
                openEvents: async (signal) => {
                    openCount++;
                    lastSignal = signal;
                    const body = new ReadableStream({
                        start(ctrl) {
                            streamCtrl = ctrl;
                            signal?.addEventListener('abort', () => { try { ctrl.close(); } catch { /* ignore */ } }, { once: true });
                        },
                    });
                    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
                },
                chatStamp: async () => { chatStampCalls++; return { exists: true, stamp: 'st-2' }; },
                relayHealth: async () => ({
                    ok: true,
                    version: 6,
                    frontDoor: { listening: true, active: false, recovery: false, lane: 'IDLE' },
                    kvTelemetry: { total: 4, kvBorrowHits: 3, kvBorrowMisses: 1, avgTtftMs: 120, cacheHitRate: 0.75, grammarFallbacks: 0, secretLeaked: 'NEVER_EXPOSE' },
                }),
                paintPing: async () => ({ available: true, problems: [] }),
                checkGate: async () => null,
            },
            toast: () => {},
            openModal: () => {},
            closeModal: () => {},
            onReloadCurrentStory: async () => { reloaded++; },
            onBookChanged: async () => { bookChanged++; },
            onSettingsChanged: async () => { settingsChanged++; },
            onModelChanged: async () => { modelChanged++; },
            broadcastChannelFactory: () => fakeBc,
        });

        extras.startEvents();
        await new Promise(r => setTimeout(r, 15));
        assert.equal(openCount, 1);

        const enc = new TextEncoder();
        // Self-echo story-saved (matching stamp 'st-1') is skipped without calling chatStamp!
        streamCtrl.enqueue(enc.encode('event: story-saved\ndata: {"type":"story-saved","seq":1,"stamp":"st-1"}\n\n'));
        // Remote story-saved (newer stamp 'st-2') triggers chatStamp + reload!
        streamCtrl.enqueue(enc.encode('event: story-saved\ndata: {"type":"story-saved","seq":2,"stamp":"st-2"}\n\n'));
        // Split SSE frame across two chunks for model-changed + book-saved + settings-saved
        streamCtrl.enqueue(enc.encode('event: model-changed\ndata: {"type":"model-chan'));
        streamCtrl.enqueue(enc.encode('ged","seq":1}\n\nevent: book-saved\ndata: {"type":"book-saved","seq":1,"stamp":"bk-2"}\n\nevent: settings-saved\ndata: {"type":"settings-saved","seq":1}\n\n'));

        await new Promise(r => setTimeout(r, 30));
        assert.equal(chatStampCalls, 1, 'self-echo stamp must skip chatStamp; remote stamp triggers sync');
        assert.equal(reloaded, 1);
        assert.equal(modelChanged, 1);
        assert.equal(bookChanged, 1);
        assert.equal(settingsChanged, 1);
        assert.ok(sentBc.some(m => m.type === 'model-changed'), 'SSE events mirror cleanly to BroadcastChannel');

        // Sibling tab BroadcastChannel message with duplicate seq is ignored; newer seq triggers handler
        bcHandler({ data: { type: 'model-changed', seq: 1, tabId: 'other-tab' } });
        bcHandler({ data: { type: 'model-changed', seq: 2, tabId: 'other-tab' } });
        await new Promise(r => setTimeout(r, 10));
        assert.equal(modelChanged, 2, 'BroadcastChannel deduplicates old seq and handles newer seq');

        // Scrubbed report exposes allowlisted numeric kvTelemetry + frontDoorLane and drops unknown keys
        const rep = await extras.buildScrubbedReport();
        assert.equal(rep.relay.frontDoorLane, 'IDLE');
        assert.equal(rep.relay.kvTelemetry.kvBorrowHits, 3);
        assert.equal(rep.sync.sseConnected, true);
        assert.equal(JSON.stringify(rep).includes('NEVER_EXPOSE'), false);

        // Hiding document immediately aborts active SSE stream; returning to foreground reconnects cleanly
        fakeDoc.hidden = true;
        docListeners.get('visibilitychange')();
        assert.equal(lastSignal.aborted, true, 'document.hidden must immediately abort /api/events stream');
        fakeDoc.hidden = false;
        docListeners.get('visibilitychange')();
        await new Promise(r => setTimeout(r, 15));
        assert.equal(openCount, 2, 'visibilitychange back to visible must reconnect /api/events cleanly');

        extras.destroy();
        assert.equal(lastSignal.aborted, true, 'destroy() must abort /api/events stream');
    });
});

test('Library safe story keys (::), parentIntegrity fork tree, Try-disabled New Story, and schema-driven World Rules editor', async () => {
    // 1. storyKey & buildStoryTree: :: filenames, parentIntegrity after parent rename, legacy forkOf.chat fallback, cycle guard
    assert.notEqual(storyKey('A.png', 'Act I:: Part 1'), storyKey('A.png', 'Act I'));
    const stories = [
        { avatar: 'N.png', file: 'Renamed:: Root', title: 'Renamed:: Root', integrity: 'uuid-root', mtime: 100, forkOf: null },
        { avatar: 'N.png', file: 'Branch:: One', title: 'Branch:: One', integrity: 'uuid-b1', mtime: 200, forkOf: { parentIntegrity: 'uuid-root', chat: 'Old Name Before Rename', at: 2 } },
        { avatar: 'N.png', file: 'Legacy Fork', title: 'Legacy Fork', integrity: 'uuid-b2', mtime: 150, forkOf: { chat: 'Renamed:: Root', at: 1 } },
        { avatar: 'N.png', file: 'CycleA', title: 'CycleA', integrity: 'cyc-a', mtime: 50, forkOf: { parentIntegrity: 'cyc-b' } },
        { avatar: 'N.png', file: 'CycleB', title: 'CycleB', integrity: 'cyc-b', mtime: 40, forkOf: { parentIntegrity: 'cyc-a' } },
    ];
    const tree = buildStoryTree(stories);
    const rootNode = tree.find(n => n.story.file === 'Renamed:: Root');
    assert.ok(rootNode, 'Root story should sit at tree root');
    assert.deepEqual(
        rootNode.children.map(c => c.story.file),
        ['Branch:: One', 'Legacy Fork'],
        'parentIntegrity groups fork even after parent rename, alongside forkOf.chat fallback',
    );
    assert.ok(tree.some(n => n.story.file === 'CycleA') || tree.some(n => n.story.file === 'CycleB'), 'cycle guard keeps corrupt metadata visible without looping');

    // 2. Library click handling preserves exact "::" story filename and disables New Story inside a Try
    const store = createStore({ storage: null });
    store.beginSession({ avatar: 'N.png', file: 'Depart Try 1', tryId: 'try-1', lines: [{ chat_metadata: { depart: {} } }] });
    const opened = [];
    let createCalled = 0;
    let bodyClick = null;
    const btnLibNew = { disabled: false, title: '' };
    const resultsEl = { innerHTML: '' };
    const searchInput = { value: '', addEventListener() {} };
    const startNewBtn = { disabled: true, isConnected: true, addEventListener(ev, fn) { if (ev === 'click') startClick = fn; } };
    let startClick = null;
    const sheetEl = { hidden: true, querySelector: (sel) => (sel === '#btnLibNew' ? btnLibNew : null) };
    const bodyEl = {
        innerHTML: '',
        addEventListener: (ev, fn) => { if (ev === 'click') bodyClick = fn; },
        querySelector: (sel) => {
            if (sel === '#libResults') return resultsEl;
            if (sel === '#libSearchInput') return searchInput;
            if (sel === '#btnStartNew') return startNewBtn;
            if (sel === '#newPlayerName' || sel === '#newWorldRules' || sel === '#btnBackToList') return { addEventListener() {}, value: '' };
            return null;
        },
        querySelectorAll: () => [],
    };
    const lib = createLibrary({
        sheetEl,
        titleEl: { textContent: '' },
        bodyEl,
        store,
        api: {
            listStories: async () => ({
                characters: [{ avatar: 'N.png', name: 'Depart Narrator' }],
                stories: [{ avatar: 'N.png', characterName: 'Narrator', file: 'Act I:: The Pier', title: 'Act I:: The Pier', preview: 'Fog.', count: 3, mtime: 10, integrity: 'u1', forkOf: null }],
                tries: [],
            }),
            listWorldRuleSources: async () => ({ packs: [], stories: [] }),
        },
        toast: () => {},
        onOpenStory: (av, f) => opened.push([av, f]),
        onCreateStory: async () => { createCalled++; },
    });
    await lib.open('list');
    assert.equal(btnLibNew.disabled, true, '#btnLibNew must be disabled while inside a Try');
    assert.match(resultsEl.innerHTML, /data-file="Act I:: The Pier"/);
    // Simulate clicking story card with "::" in filename
    await bodyClick({
        target: {
            closest(sel) {
                if (sel === '[data-open-story]') return { dataset: { avatar: 'N.png', file: 'Act I:: The Pier' } };
                return null;
            },
        },
    });
    assert.deepEqual(opened, [['N.png', 'Act I:: The Pier']], 'clicking :: story must pass exact intact filename');

    // New view inside Try disables #btnStartNew and ignores click
    store.state.ui.libraryView = 'new';
    lib.render();
    assert.match(bodyEl.innerHTML, /id="btnStartNew"[^>]*disabled/);
    assert.match(bodyEl.innerHTML, /disabled while an ephemeral Try is open/i);
    await startClick?.();
    assert.equal(createCalled, 0, 'New Story inside Try must never call onCreateStory');

    // 3. World Rules Manager auto-escapes untrusted pack names in Overview HTML
    const wrStore = createStore({ storage: null });
    wrStore.beginSession({
        avatar: 'N.png',
        file: 'Main',
        lines: [{ chat_metadata: { depart: { title: 'Main', worldRules: { enabled: true, id: 'harbor', name: 'Harbor <Pack>' } } } }],
    });
    let modalSpec = null;
    openWorldRulesManager({
        store: wrStore,
        api: { listWorldRuleSources: async () => ({ packs: [], anchors: ['british'], dramaticPresets: ['Hero'] }) },
        toast: () => {},
        openModal: (spec) => { modalSpec = spec; },
        voices: {},
        onApplied: async () => ({ status: 'saved' }),
    });
    assert.ok(modalSpec, 'openWorldRulesManager should open modal');
    const fakeBody = { innerHTML: '', contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
    modalSpec.onMount(fakeBody);
    assert.match(fakeBody.innerHTML, /value="Harbor &lt;Pack&gt;"/, 'World Rules Overview auto-escapes pack name');
    assert.equal(fakeBody.innerHTML.includes('<Pack>'), false);
    modalSpec.onClose();
});

test('Setup Wizard UI & Voice Studio Help links: browser-first reassurance, hardware-matched SFW picks, and /help anchors', async () => {
    const { openSetupWizard } = await import('../web/js/setup-ui.js');
    const store = createStore({ storage: null });

    let modalSpec = null;
    const presetListeners = new Map();
    const fakeBody = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll(sel) {
            if (sel === '[data-setup-preset]') {
                return ['koboldcpp', 'ollama', 'lmstudio', 'llama-server'].map(id => ({
                    dataset: { setupPreset: id },
                    addEventListener: (ev, fn) => { if (ev === 'click') presetListeners.set(id, fn); },
                }));
            }
            return [];
        },
    };

    openSetupWizard({
        store,
        api: {
            gateEnabled: false,
            async getSetupStatus() {
                return {
                    ok: true,
                    detected: [],
                    presets: [
                        { id: 'koboldcpp', label: 'KoboldCpp', backend: 'koboldcpp', host: '127.0.0.1', port: 5011, recommended: true },
                        { id: 'ollama', label: 'Ollama', backend: 'openai-compat', host: '127.0.0.1', port: 11434 },
                        { id: 'lmstudio', label: 'LM Studio', backend: 'openai-compat', host: '127.0.0.1', port: 1234 },
                        { id: 'llama-server', label: 'llama-server', backend: 'openai-compat', host: '127.0.0.1', port: 8080 },
                    ],
                    hardware: { platform: 'darwin', arch: 'arm64', totalMemoryGB: 64 },
                    current: { backend: 'koboldcpp', host: '127.0.0.1', port: 5011, model: '', modelsDir: './models', playerName: 'Traveler', connected: false },
                    localFiles: { kcppBinaryFound: false, ggufCount: 0, ggufNames: [] },
                    optional: { ttsBackend: 'mlx', ttsReady: false, painterProvider: 'mflux', painterReady: false },
                };
            },
        },
        openModal: (spec) => { modalSpec = spec; },
        toast: () => {},
        onApplied: async () => {},
    });

    assert.ok(modalSpec, 'openSetupWizard must open modal');
    modalSpec.onMount(fakeBody);
    await new Promise(r => setTimeout(r, 20));

    assert.match(fakeBody.innerHTML, /No Tailscale, passkeys, or extra services/i);
    assert.match(fakeBody.innerHTML, /href="\/help#quickstart"/);
    assert.match(fakeBody.innerHTML, /href="\/help#models"/);
    assert.match(fakeBody.innerHTML, /href="\/help#voices"/);
    assert.match(fakeBody.innerHTML, /href="\/help#painting"/);
    assert.match(fakeBody.innerHTML, /href="\/help#remote"/);
    assert.match(fakeBody.innerHTML, /Glistening-Gem-31B-v2\.2/, '64 GB KoboldCpp setup must surface primary SFW model pick');
    assert.match(fakeBody.innerHTML, /64 GB memory · macOS · Apple Silicon/);

    // Switching preset to Ollama dynamically recomputes recommendations to show ollama pull command
    presetListeners.get('ollama')?.();
    assert.match(fakeBody.innerHTML, /ollama pull /);
    modalSpec.onClose();

    // Voice Studio card editor includes direct Custom voice guide link to /help#voices
    const voiceUiSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/js/voice-studio-ui.js'), 'utf8');
    assert.match(voiceUiSrc, /href="\/help#voices"[^>]*>Custom voice guide<\/a>/);
});

test('Wave 3C regressions: World Rules JSON tuple keys (:: safe) & painter orphan cleanup on failed commit', async () => {
    const { renderWorldRuleSourceOptions, importWorldRuleChoice } = await import('../web/js/world-rules-model.js');
    const { createPainterController } = await import('../web/js/painter.js');
    const { createStore } = await import('../web/js/store.js');

    // 1. World Rules story keys handle "::" in avatar and filename losslessly via JSON tuples
    const htmlOpts = renderWorldRuleSourceOptions({
        stories: [{ avatar: 'Dr::Guide.png', file: 'Act::One::Harbour', title: 'Harbour', rulesName: 'Sea Pack' }],
    });
    const m = htmlOpts.match(/<option value="([^"]+)"[^>]*>From story:/);
    assert.ok(m, 'must render story option');
    const choiceVal = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    let importedArgs = null;
    await importWorldRuleChoice({
        importWorldRules: async (args) => { importedArgs = args; return { rules: { enabled: true } }; },
    }, choiceVal);
    assert.deepEqual(importedArgs, { sourceAvatar: 'Dr::Guide.png', sourceFile: 'Act::One::Harbour' });

    // 2. Painter cleans up newly painted orphan image when story save fails with status 'error'
    const deletedUrls = [];
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Guide.png',
        file: 'OrphanTest',
        lines: [
            { chat_metadata: { depart: { title: 'Orphan Test' } } },
            { is_user: false, mes: 'The brass lantern burns bright.' },
        ],
    });
    let startedItemId = 'p-0';
    const painter = createPainterController({
        store,
        api: {
            imageModels: async () => ({ available: true, models: [] }),
            paintStart: async (payload) => {
                startedItemId = payload?.items?.[0]?.id || 'p-0';
                return { job: 'job-orphan-1' };
            },
            paintStatus: async () => ({
                id: 'job-orphan-1', phase: 'done', total: 1, done: 1, endedAt: Date.now(),
                results: [{ id: startedItemId, url: '/user/images/Guide/depart-new-orphan.png', seed: 42 }],
                failed: [],
            }),
            paintCancel: async () => ({}),
            deleteImage: async (url) => { deletedUrls.push(url); return { ok: true }; },
        },
        toast: () => {},
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async () => '',
        persistStory: async () => { throw new Error('save failed'); },
        persistBook: async () => { throw new Error('save failed'); },
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });
    await painter.paintPassage(0, { seeText: 'Lantern in the rain', mature: true });
    assert.deepEqual(deletedUrls, [{ path: '/user/images/Guide/depart-new-orphan.png', tryId: '' }], 'failed story save after painting must delete newly painted orphan image');
});

test('Painter wake-aware polling, helper network retry, and friendly connection-lost error toast', async () => {
    const { createPainterController } = await import('../web/js/painter.js');
    const { createStore } = await import('../web/js/store.js');
    const { withMockGlobals } = await import('./lib/fixtures.mjs');

    const docListeners = new Map();
    const doc = {
        hidden: false,
        addEventListener(ev, fn) { (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push(fn); },
        removeEventListener(ev, fn) {
            const arr = docListeners.get(ev);
            if (arr) docListeners.set(ev, arr.filter(f => f !== fn));
        },
    };
    const win = { addEventListener() {}, removeEventListener() {} };

    await withMockGlobals({ document: doc, window: win }, async () => {
        const store = createStore({ storage: null });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'WakePaint',
            lines: [
                { chat_metadata: { depart: { title: 'Wake Paint' } } },
                { is_user: false, mes: 'Rain silvers the harbour stones.' },
            ],
        });

        let helperCalls = 0;
        let statusCalls = 0;
        const toasts = [];
        const phases = [];
        store.subscribe((st, topic) => {
            if (topic === 'painting' && st.painting?.phase) phases.push(st.painting.phase);
        });

        const painter = createPainterController({
            store,
            api: {
                paintStart: async () => {
                    // Simulate user switching apps right as painting starts
                    doc.hidden = true;
                    return { job: 'job-wake-1' };
                },
                paintStatus: async () => {
                    statusCalls++;
                    assert.equal(doc.hidden, false, 'paintStatus must not burn retries while document.hidden is true');
                    return {
                        phase: 'done',
                        endedAt: Date.now(),
                        results: [{ id: 'p-0', url: '/user/images/Guide/harbour.jpg', seed: 11 }],
                    };
                },
                paintCancel: async () => ({}),
                deleteImage: async () => ({}),
            },
            toast: (m, k) => toasts.push({ m, k }),
            bannerEl: { hidden: true },
            bannerTextEl: { textContent: '' },
            bannerCancelBtn: null,
            lightboxEl: null,
            runFaithfulHelper: async () => {
                helperCalls++;
                if (helperCalls === 1) throw new TypeError('Load failed');
                return 'Rain-slicked harbour stones under a brass lantern.';
            },
            persistStory: async () => ({ stamp: 's2' }),
            persistBook: async () => ({}),
            persistSettings: async () => {},
            onRender: () => {},
            pollMs: 0,
        });

        const run = painter.paintPassage(0, { seeText: 'Harbour at dusk' });
        // Give paintStart time to resolve and park on document.hidden === true
        await new Promise(r => setTimeout(r, 980));
        assert.equal(statusCalls, 0, 'poll loop must stay paused while hidden');

        // Resume app -> visibilitychange immediately wakes paintStatus and finishes
        doc.hidden = false;
        for (const fn of [...(docListeners.get('visibilitychange') || [])]) fn();
        await run;

        assert.equal(helperCalls, 2, 'transient TypeError during visual prompt composition must retry once');
        assert.equal(statusCalls, 1, 'poll loop must resume immediately on visibilitychange');
        assert.ok(phases.includes('composing'), 'must show composing phase while describing scene');
        assert.ok(toasts.some(t => t.m === 'Picture ready' && t.k === 'ok'));

        // Unrecoverable TypeError maps to clear connection-lost message instead of raw "Load failed"
        const errToasts = [];
        const failingPainter = createPainterController({
            store,
            api: {
                paintStart: async () => { throw new TypeError('Load failed'); },
                paintStatus: async () => ({}),
                paintCancel: async () => ({}),
                deleteImage: async () => ({}),
            },
            toast: (m, k) => errToasts.push({ m, k }),
            bannerEl: { hidden: true },
            bannerTextEl: { textContent: '' },
            bannerCancelBtn: null,
            lightboxEl: null,
            runFaithfulHelper: async () => 'A quiet cobbled alley.',
            persistStory: async () => ({ stamp: 's3' }),
            persistBook: async () => ({}),
            persistSettings: async () => {},
            onRender: () => {},
            pollMs: 0,
        });
        await failingPainter.paintPassage(0, { seeText: 'Alley', mature: true });
        assert.equal(errToasts.length, 1);
        assert.match(errToasts[0].m, /Connection lost while painting/i);
        assert.ok(!/^Load failed$/i.test(errToasts[0].m), 'must never leak raw WebKit "Load failed" toast');
    });
});

test('Missing voice/painter setup offers and unified /help graphical setup walkthrough', async () => {
    const { createVoicesController } = await import('../web/js/voices.js');
    const { createPainterController } = await import('../web/js/painter.js');
    const { createStore } = await import('../web/js/store.js');
    const { SETUP_STEPS, resolveInitialStep, mountHelpSetup } = await import('../web/js/help.js');
    const { withMockGlobals } = await import('./lib/fixtures.mjs');

    // 1. Voice missing -> opens "Set up Read Aloud?" modal for host admin and navigates to /help?step=voices#setup
    const fakeLoc = { href: 'http://127.0.0.1:8000/' };
    class FakeAudioContext {
        constructor() { this.state = 'running'; this.sampleRate = 24000; this.destination = {}; }
        async resume() {}
        async close() {}
        createBuffer() { return {}; }
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} }; }
    }
    const fakeDoc = { hidden: false, addEventListener() {}, removeEventListener() {}, querySelector: () => null, getElementById: () => null };
    const fakeWin = { AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
    await withMockGlobals({ location: fakeLoc, document: fakeDoc, window: fakeWin }, async () => {
        const store = createStore({ storage: null });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'VoiceOffer',
            lines: [
                { chat_metadata: { integrity: 'int-v1', depart: { title: 'Voice Offer' } } },
                { is_user: false, mes: 'The sea wind whistles through the rigging.' },
            ],
        });
        let voiceModal = null;
        const voiceToasts = [];
        const voices = createVoicesController({
            store,
            api: {
                voicesRaw: async () => new Response(JSON.stringify({ error: 'voice_missing' }), {
                    status: 503,
                    headers: { 'Content-Type': 'application/json' },
                }),
                acquireWakeLock: () => {},
                releaseWakeLock: () => {},
            },
            toast: (m, k) => voiceToasts.push({ m, k }),
            openModal: (spec) => { voiceModal = spec; },
            flush: async () => {},
            persistBook: async () => {},
        });
        voices.readLast();
        await new Promise(r => setTimeout(r, 25));
        assert.ok(voiceModal, 'missing speech model for admin must open setup offer modal');
        assert.equal(voiceModal.title, 'Set up Read Aloud?');
        const setupBtn = voiceModal.buttons.find(b => b.primary);
        assert.equal(setupBtn.label, 'Set up Read Aloud');
        let closed = false;
        setupBtn.onClick(() => { closed = true; });
        assert.equal(closed, true);
        assert.equal(fakeLoc.href, '/help?step=voices#setup');

        // Non-admin member gets clear info toast instead of host-setup modal
        store.state.account = { isAdmin: false, handle: 'guest' };
        voiceModal = null;
        voices.readLast();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(voiceModal, null, 'non-admin member must not be shown host setup modal');
        assert.ok(voiceToasts.some(t => /ask the host admin/i.test(t.m)));

        // 2. Painter 503 -> opens "Set up Scene Painting?" modal for host admin and navigates to /help?step=painting#setup
        store.state.account = { isAdmin: true, handle: 'admin' };
        let paintModal = null;
        const painter = createPainterController({
            store,
            api: {
                paintStart: async () => { throw Object.assign(new Error('Painting is not configured'), { status: 503 }); },
                paintStatus: async () => ({}),
                paintCancel: async () => ({}),
                deleteImage: async () => ({}),
            },
            toast: () => {},
            openModal: (spec) => { paintModal = spec; },
            bannerEl: { hidden: true },
            bannerTextEl: { textContent: '' },
            bannerCancelBtn: null,
            lightboxEl: null,
            runFaithfulHelper: async () => 'A windswept dock at twilight.',
            persistStory: async () => ({}),
            persistBook: async () => ({}),
            persistSettings: async () => {},
            onRender: () => {},
            pollMs: 0,
        });
        await painter.paintPassage(0, { seeText: 'Dock', mature: true });
        assert.ok(paintModal, '503 painting unavailable for admin must open setup offer modal');
        assert.equal(paintModal.title, 'Set up Scene Painting?');
        paintModal.buttons.find(b => b.primary).onClick(() => {});
        assert.equal(fakeLoc.href, '/help?step=painting#setup');
    });

    // 3. /help step resolver & SETUP_STEPS metadata
    assert.deepEqual(SETUP_STEPS.map(s => s.id), ['story', 'voices', 'painting', 'remote', 'done']);
    assert.deepEqual(SETUP_STEPS.filter(s => s.optional).map(s => s.id), ['voices', 'painting', 'remote']);
    assert.equal(resolveInitialStep('?step=voices', '#setup'), 'voices');
    assert.equal(resolveInitialStep('?step=painting', ''), 'painting');
    assert.equal(resolveInitialStep('', '#voice-clone'), 'voices');
    assert.equal(resolveInitialStep('', '#remote'), 'remote');
    assert.equal(resolveInitialStep('', ''), 'story');

    // 4. mountHelpSetup graphical walkthrough: Windows Read Aloud probe + save + skipping Painting/Remote + member fallback
    const makeFakeRoot = () => {
        const listeners = new Map();
        const root = {
            innerHTML: '',
            querySelector: () => null,
            querySelectorAll(sel) {
                const re = sel === '[data-act]'
                    ? /data-act="([^"]+)"/g
                    : (sel === '[data-step-nav]' ? /data-step-nav="([^"]+)"/g : null);
                if (!re) return [];
                const found = [];
                let m;
                while ((m = re.exec(root.innerHTML)) !== null) {
                    const key = m[1];
                    const dataset = sel === '[data-act]' ? { act: key } : { stepNav: key };
                    found.push({
                        dataset,
                        addEventListener(ev, fn) { if (ev === 'click') listeners.set(`${sel}:${key}`, fn); },
                    });
                }
                return found;
            },
            click(sel, val) { return listeners.get(`${sel}:${val}`)?.(); },
        };
        return root;
    };

    const probeCalls = [];
    const applyCalls = [];
    const previewCalls = [];
    let ttsConfigured = false;
    const winRoot = makeFakeRoot();
    const wizard = mountHelpSetup(winRoot, {
        initialStep: 'story',
        api: {
            setAccountHandle: () => {},
            ping: async () => ({ version: '0.1.0', user: { handle: 'admin', isAdmin: true } }),
            status: async () => ({
                ok: true,
                detected: [],
                presets: [{ id: 'koboldcpp', label: 'KoboldCpp', backend: 'koboldcpp', host: '127.0.0.1', port: 5011, recommended: true }],
                hardware: { platform: 'win32', arch: 'x64', totalMemoryGB: 24 },
                current: { backend: 'koboldcpp', host: '127.0.0.1', port: 5011, model: '', modelsDir: './models', playerName: 'Traveler', connected: true },
                localFiles: { kcppBinaryFound: true, ggufCount: 1, ggufNames: ['Glistening-Gem'] },
                optional: { ttsBackend: ttsConfigured ? 'openai-tts' : 'none', ttsReady: ttsConfigured, painterProvider: 'none', painterReady: false },
                tts: { backend: ttsConfigured ? 'openai-tts' : 'none', endpoint: ttsConfigured ? 'http://127.0.0.1:8880' : '', model: 'kokoro', defaultVoice: 'af_heart', ready: ttsConfigured, mlx: {}, detected: [] },
                painter: { provider: 'none', endpoint: '', remoteModel: '', unloadLlm: false, ready: false, mfluxReady: false, detected: [] },
                gate: { enabled: false, port: 8001, tailscaleServe: false },
            }),
            downloadStatus: async () => ({ ok: true, download: { state: 'idle' } }),
            probeAddon: async (p) => {
                probeCalls.push(p);
                if (p.kind === 'painter') return { ok: false, endpoint: p.endpoint, error: `No local image server answered at ${p.endpoint}.` };
                return { ok: true, endpoint: p.endpoint, voices: ['af_heart', 'am_adam'] };
            },
            previewVoice: async (p) => { previewCalls.push(p); return { ok: true, blob: async () => new Blob([]) }; },
            applyAddon: async (p) => { applyCalls.push(p); ttsConfigured = true; return { ok: true }; },
        },
    });
    await new Promise(r => setTimeout(r, 25));

    // Step 1: player name is prominent BEFORE the Advanced dropdown (never hidden!)
    const playerIdx = winRoot.innerHTML.indexOf('id="hsPlayerName"');
    const storyAdvIdx = winRoot.innerHTML.indexOf('id="hsStoryAdv"');
    assert.ok(playerIdx > 0 && storyAdvIdx > playerIdx, 'Player name input must appear prominently outside Advanced dropdown');
    assert.ok(winRoot.innerHTML.includes('data-download-banner="1"'), 'Step 1 must isolate download progress banner for in-place DOM updates');

    await winRoot.click('[data-act]', 'next-story');
    assert.match(winRoot.innerHTML, /2\. Read Aloud/);
    assert.match(winRoot.innerHTML, /Kokoro-FastAPI on Windows/);
    assert.match(winRoot.innerHTML, /Heart — Warm, expressive American female/);
    assert.match(winRoot.innerHTML, /Hear sample/);
    assert.match(winRoot.innerHTML, /Skip for now/);
    assert.ok(winRoot.innerHTML.indexOf('id="hsTtsVoicePick"') < winRoot.innerHTML.indexOf('id="hsVoiceAdv"'), 'Voice dropdown stays outside Advanced');

    await winRoot.click('[data-act]', 'preview-voice');
    assert.equal(previewCalls.length, 1);
    assert.equal(previewCalls[0].voice, 'af_heart');

    await winRoot.click('[data-act]', 'probe-voices');
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0].kind, 'tts');
    assert.match(winRoot.innerHTML, /Connected — 2 voices ready/);

    await winRoot.click('[data-act]', 'save-voices');
    assert.equal(applyCalls.length, 1);
    assert.equal(applyCalls[0].endpoint, 'http://127.0.0.1:8880');
    assert.match(winRoot.innerHTML, /3\. Scene Painting/, 'saving Read Aloud advances to Scene Painting step');
    assert.match(winRoot.innerHTML, /Stable Diffusion WebUI Forge/);
    assert.match(winRoot.innerHTML, /id="hsPaintUnload" type="checkbox" checked/, 'Forge with KoboldCpp defaults to temporarily unloading LLM while painting');

    await winRoot.click('[data-act]', 'probe-paint');
    assert.match(winRoot.innerHTML, /dep-setup-msg is-warn/, 'unreachable optional painter shows calm guidance, not scary red error');
    assert.match(winRoot.innerHTML, /Skip for now/, 'unreachable optional painter explains how to skip or launch Forge');

    await winRoot.click('[data-act]', 'skip-paint');
    assert.match(winRoot.innerHTML, /4\. Phone &amp; Tablet Access/, 'skipping Painting advances to Phone & Tablet step');

    await winRoot.click('[data-act]', 'skip-remote');
    assert.match(winRoot.innerHTML, /5\. You’re ready to play/);
    assert.match(winRoot.innerHTML, /Skipped/, 'summary reflects skipped optional steps');
    wizard.destroy();

    // Non-admin member on /help sees friendly read-only banner instead of host setup controls
    const memberRoot = makeFakeRoot();
    const memberWiz = mountHelpSetup(memberRoot, {
        api: {
            setAccountHandle: () => {},
            ping: async () => ({ version: '0.1.0', user: { handle: 'friend', isAdmin: false } }),
            status: async () => { throw new Error('should not fetch admin setup status for member'); },
            downloadStatus: async () => ({ ok: true, download: { state: 'idle' } }),
        },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.match(memberRoot.innerHTML, /Host setup is managed by the host admin/i);
    memberWiz.destroy();

    // Voice Studio unavailability copy links directly to /help?step=voices#setup
    const voiceStudioSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/js/voice-studio-ui.js'), 'utf8');
    assert.match(voiceStudioSrc, /\/help\?step=voices#setup/);
});

test('Track 3 invariants: JSON continuity rejection, digestPlan/storyRecap, store defaultPlayerName, resolveLlmPreset, api onNeedFresh', async () => {
    const { readContinuity, parseMemoryOutput, digestPlan, storyRecap, writeManualSummary, summaryAt, refreshRecap } = await import('../shared/lib/memory.js');
    const { resolveLlmPreset, LOCAL_LLM_PRESETS } = await import('../shared/lib/recommended-models.js');

    // 1. Raw off-schema JSON never persists as prose in continuity/memory
    assert.equal(readContinuity('{"foo":"bar"}', 'Clara held the key.', parseMemoryOutput).text, '');
    assert.equal(readContinuity('[{"step":1}]', 'Clara held the key.', parseMemoryOutput).text, '');
    assert.equal(parseMemoryOutput('{"bad":true}').text, '');

    // 2. digestPlan({ force: true }) excludes manual memories, clears non-anchored summaryBase, and storyRecap prefers storySummary
    const meta = {
        continuityVersion: 1,
        memories: [
            { id: 'm1', from: 0, to: 9, text: 'Auto one.', arc: 'Auto one.' },
            { id: 'm2', from: 10, to: 19, text: 'Manual edit.', arc: 'Manual edit.', manual: true },
        ],
    };
    writeManualSummary(meta, 'Manual story summary.');
    assert.equal(storyRecap(meta), 'Manual story summary.');
    const plan = digestPlan(meta, { force: true });
    assert.equal(plan?.clearBase, true);
    assert.equal(plan?.text, 'Auto one.');
    delete meta.summaryBase;
    meta.arcDigest = { to: plan.to, text: 'Condensed auto.' };
    refreshRecap(meta);
    assert.equal(summaryAt(meta), 'Condensed auto.\nManual edit.');

    // 3. store defaultPlayerName isn't shadowed by saved Traveler default; export omits non-explicit userName
    const st = createStore({ storage: null });
    st.applyServerSettings({ settings: { userName: 'Traveler', theme: 'dark' }, default_player_name: 'Aria' });
    assert.equal(st.activeSettings().userName, 'Aria');
    assert.equal('userName' in st.exportMergedSettings(), false);
    st.setDefaultPlayerName('Rowan');
    assert.equal(st.activeSettings().userName, 'Rowan');

    // 4. resolveLlmPreset preserves current OpenAI-compat preset on custom ports
    assert.equal(resolveLlmPreset(LOCAL_LLM_PRESETS, 'openai-compat', 1235, 'lmstudio'), 'lmstudio');
    assert.equal(resolveLlmPreset(LOCAL_LLM_PRESETS, 'koboldcpp', 18611, 'koboldcpp'), 'koboldcpp');

    // 5. createApi onNeedFresh retries 403 needFresh once
    let freshCalls = 0, reqCount = 0;
    const api = createApi({
        onNeedFresh: async () => { freshCalls++; return true; },
        fetchImpl: async () => (++reqCount === 1
            ? new Response(JSON.stringify({ error: 'Confirm', needFresh: true }), { status: 403 })
            : new Response(JSON.stringify({ ok: true, download: { state: 'running' } }), { status: 202 })),
    });
    const dl = await api.startDownload({ target: 'koboldcpp' });
    assert.equal(freshCalls, 1);
    assert.equal(dl.ok, true);
});

test('Round 2 Track B: World Pack delete reconciliation, Save-as-pack asset preservation/confirm, clamp empty fallback, and card draft live portrait', async () => {
    const { clamp } = await import('../web/js/world-rules-model.js');
    const { renderPlotTab } = await import('../web/js/tools-plot.js');
    const { renderCardsTab } = await import('../web/js/tools-cards.js');

    // 1. clamp() honors fallback on empty/whitespace/nullish inputs while keeping explicit 0
    assert.equal(clamp('', 0, 1, 0.45), 0.45);
    assert.equal(clamp('   ', 0.8, 1.25, 1.0), 1.0);
    assert.equal(clamp(null, 0, 1, 0.55), 0.55);
    assert.equal(clamp('0', 0, 1, 0.45), 0);

    // 2. Pack delete calls onPackSaved(null), reconciles library.js selectedRuleChoice (no 404), and refreshes tools-plot.js picker
    let packs = [
        { id: 'guild', name: 'Clockwork Guild', scenarioCount: 1, cardCount: 1, scenarios: [{ id: 'sc1', title: 'Clockwork', essentials: 'E', opening: 'O' }], tags: ['Scenarios'] },
        { id: 'temp', name: 'Temp Pack', scenarioCount: 1, cardCount: 0, scenarios: [{ id: 'sc2', title: 'Temp Sc', essentials: 'TE', opening: 'TO' }], tags: ['Scenarios'] },
    ];
    let onPackSavedCb = null;
    const importedIds = [];
    const createdStories = [];
    const store = createStore({ storage: null });
    store.state.characters = [{ avatar: 'N.png', name: 'Narrator' }];

    const listeners = new Map();
    const selEl = { innerHTML: '', value: '', addEventListener: (ev, fn) => listeners.set(`sel:${ev}`, fn) };
    const chipsEl = { innerHTML: '', querySelectorAll: () => [] };
    const startBtn = { disabled: false, isConnected: true, addEventListener: (ev, fn) => listeners.set(`start:${ev}`, fn) };
    const manageBtn = { addEventListener: (ev, fn) => listeners.set(`manage:${ev}`, fn) };
    const libBody = {
        innerHTML: '',
        addEventListener() {},
        querySelector(sel) {
            if (sel === '#newWorldRules') return selEl;
            if (sel === '#newScenarioChips') return chipsEl;
            if (sel === '#btnStartNew') return startBtn;
            if (sel === '#btnNewManagePacks') return manageBtn;
            if (sel === '#newTitle') return { value: 'T', addEventListener() {} };
            if (sel === '#newPlayerName') return { value: 'Alex', addEventListener() {} };
            if (sel === '#newEssentials' || sel === '#newOpening') return { value: '', addEventListener() {} };
            if (sel === '#btnBackToList') return { addEventListener() {} };
            return null;
        },
        querySelectorAll: () => [],
    };
    const lib = createLibrary({
        sheetEl: { hidden: true, querySelector: () => null },
        titleEl: { textContent: '' },
        bodyEl: libBody,
        store,
        api: {
            listStories: async () => ({ characters: store.state.characters, stories: [], tries: [] }),
            listWorldRuleSources: async () => ({ packs: structuredClone(packs), stories: [] }),
            importWorldRules: async ({ packId }) => { importedIds.push(packId); return { rules: { enabled: true, id: packId } }; },
        },
        toast: () => {},
        onCreateStory: async (payload) => { createdStories.push(payload); },
        onOpenWorldPacks: (cb) => { onPackSavedCb = cb; },
    });
    store.state.ui.libraryOpen = true;
    store.state.ui.libraryView = 'new';
    lib.render();
    await new Promise(r => setTimeout(r, 15));
    listeners.get('sel:change')?.({ target: { value: 'pack::temp' } });
    listeners.get('manage:click')?.();
    assert.equal(typeof onPackSavedCb, 'function');

    // Open World Rules manager, delete 'temp', verify onPackSaved fires and clears stale selection
    let wrModal = null;
    const delHandlers = new Map();
    const wrBody = {
        innerHTML: '', contains: () => false, querySelector: () => null,
        querySelectorAll(sel) {
            if (sel === '[data-wr-del-pack]') {
                return packs.map(p => ({ dataset: { wrDelPack: p.id }, addEventListener: (ev, fn) => { if (ev === 'click') delHandlers.set(p.id, fn); } }));
            }
            return [];
        },
    };
    openWorldRulesManager({
        store,
        packOnly: true,
        onPackSaved: onPackSavedCb,
        api: {
            listWorldRuleSources: async () => ({ packs: structuredClone(packs), anchors: [], dramaticPresets: [] }),
            deleteWorldRulesPack: async (id) => { packs = packs.filter(p => p.id !== id); },
        },
        toast: () => {},
        openModal: (m) => { wrModal = m; },
        voices: {},
    });
    wrModal.onMount(wrBody);
    await new Promise(r => setTimeout(r, 15));
    await withMockGlobals({ confirm: () => true }, async () => { await delHandlers.get('temp')?.(); });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(selEl.innerHTML.includes('pack::temp'), false, 'deleted pack must vanish from #newWorldRules');
    await listeners.get('start:click')?.();
    assert.deepEqual(importedIds, [], 'Start story must not import deleted pack');
    assert.equal(createdStories[0]?.worldRules, null);
    wrModal.onClose();

    // tools-plot.js refreshes #plotWorldRulesPicker via onPackSaved
    const plotStore = createStore({ storage: null });
    plotStore.beginSession({ avatar: 'N.png', file: 'Main', lines: [{ chat_metadata: { depart: { title: 'Main' } } }] });
    const plotPicker = { innerHTML: '', value: 'pack::guild' };
    let editWrClick = null;
    let plotWrModal = null;
    renderPlotTab({
        bodyEl: {
            innerHTML: '',
            querySelector(sel) {
                if (sel === '#plotWorldRulesPicker') return plotPicker;
                if (sel === '#btnEditWorldRules') return { addEventListener: (ev, fn) => { if (ev === 'click') editWrClick = fn; } };
                return { addEventListener() {}, value: '' };
            },
            querySelectorAll: () => [],
        },
        store: plotStore,
        api: {
            listWorldRuleSources: async () => ({ packs: structuredClone(packs), stories: [] }),
            deleteWorldRulesPack: async (id) => { packs = packs.filter(p => p.id !== id); },
        },
        toast: () => {},
        openModal: (m) => { plotWrModal = m; },
        voices: {},
        painter: {},
        onSaveMeta: async () => ({}),
        state: { plotSetupOpen: true, plotDraft: null },
    });
    await new Promise(r => setTimeout(r, 15));
    assert.match(plotPicker.innerHTML, /pack::guild/);
    editWrClick();
    const plotDel = new Map();
    plotWrModal.onMount({
        innerHTML: '', contains: () => false, querySelector: () => null,
        querySelectorAll: (sel) => sel === '[data-wr-del-pack]' ? packs.map(p => ({ dataset: { wrDelPack: p.id }, addEventListener: (ev, fn) => { if (ev === 'click') plotDel.set(p.id, fn); } })) : [],
    });
    await new Promise(r => setTimeout(r, 15));
    await withMockGlobals({ confirm: () => true }, async () => { await plotDel.get('guild')?.(); });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(plotPicker.innerHTML.includes('pack::guild'), false, 'Plot picker must drop deleted pack via onPackSaved');
    plotWrModal.onClose();

    // 3. Save as pack from pack-derived story preserves origin scenarios/starterCards, aborts on fetch failure, and confirms on collision
    const storyStore = createStore({ storage: null });
    storyStore.beginSession({
        avatar: 'N.png', file: 'GuildRun',
        lines: [
            { chat_metadata: { depart: { title: 'GuildRun', worldRules: { enabled: true, id: 'clockwork-guild', name: 'Clockwork Guild' } } } },
            { is_user: false, mes: 'Gears turn.' },
        ],
    });
    const savedPayloads = [];
    const errToasts = [];
    let failImport = false;
    let mStory = null;
    openWorldRulesManager({
        store: storyStore,
        api: {
            listWorldRuleSources: async () => ({ packs: [{ id: 'clockwork-guild', name: 'Clockwork Guild', scenarioCount: 1, cardCount: 1 }], anchors: [], dramaticPresets: [] }),
            importWorldRules: async () => {
                if (failImport) throw new Error('disk busy');
                return { rules: { enabled: true, id: 'clockwork-guild', name: 'Clockwork Guild', scenarios: [{ id: 's1', title: 'Kept Sc' }], starterCards: [{ comment: 'Kept Card' }] } };
            },
            saveWorldRulesPack: async (p) => { savedPayloads.push(structuredClone(p)); return { pack: { id: p.id, rules: p.rules } }; },
        },
        toast: (m, k) => { if (k === 'error') errToasts.push(m); },
        openModal: (m) => { mStory = m; },
        voices: {},
    });
    const emptyBody = { innerHTML: '', contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
    mStory.onMount(emptyBody);
    // Abort on fetch failure before initial refreshSources finishes -> must NOT overwrite with empty arrays
    failImport = true;
    await mStory.buttons.find(b => b.label === 'Save as pack').onClick();
    assert.equal(savedPayloads.length, 0, 'failed origin pack fetch must abort Save as pack');
    assert.ok(errToasts.some(m => /disk busy/.test(m)));
    // Succeed -> preserves origin pack scenarios and starterCards
    failImport = false;
    await mStory.buttons.find(b => b.label === 'Save as pack').onClick();
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].rules.scenarios.length, 1);
    assert.equal(savedPayloads[0].rules.starterCards.length, 1);
    mStory.onClose();

    // Name collision in Pack Manager prompts confirm and aborts when declined
    let mCol = null;
    let confirmPrompt = '';
    const colSaved = [];
    openWorldRulesManager({
        store: storyStore,
        packOnly: true,
        api: {
            listWorldRuleSources: async () => ({ packs: [{ id: 'custom-world-rules', name: 'Custom World Rules', scenarioCount: 2, cardCount: 1 }], anchors: [], dramaticPresets: [] }),
            saveWorldRulesPack: async (p) => { colSaved.push(p); return { pack: { id: p.id, rules: p.rules } }; },
        },
        toast: () => {},
        openModal: (m) => { mCol = m; },
        voices: {},
    });
    mCol.onMount(emptyBody);
    await withMockGlobals({ confirm: (msg) => { confirmPrompt = msg; return false; } }, async () => {
        await mCol.buttons.find(b => b.label === 'Save as pack').onClick();
    });
    assert.match(confirmPrompt, /Overwrite saved pack "Custom World Rules"/);
    assert.equal(colSaved.length, 0, 'declining overwrite confirmation must abort Save as pack');
    mCol.onClose();

    // 4. tools-cards.js editingDraft preserves fresh baseCard.depart_portrait and never resurrects detached depart_speaker_id
    const cardStore = createStore({ storage: null });
    cardStore.beginSession({
        avatar: 'N.png', file: 'Main', book: 'Chat Book Main',
        bookData: { entries: { 0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Old', depart_portrait: { url: '/user/images/N/fresh.jpg' } } } },
        lines: [{ chat_metadata: { depart: { title: 'Main' } } }],
    });
    let saveClick = null;
    const cardBody = {
        innerHTML: '',
        querySelector(sel) {
            if (sel === '#btnCardSave') return { disabled: false, addEventListener: (ev, fn) => { if (ev === 'click') saveClick = fn; } };
            if (sel === '#cName') return { value: 'Elena', addEventListener() {} };
            if (sel === '#cContent') return { value: 'Edited bio', addEventListener() {} };
            if (sel === '#cKeys') return { value: 'Elena', addEventListener() {} };
            if (sel === '#cKind') return { value: 'character', addEventListener() {} };
            return { addEventListener() {}, value: '', checked: false };
        },
        querySelectorAll: () => [],
    };
    const cardState = {
        editingCardUid: 0, editingCardBook: '',
        editingDraft: { uid: 0, comment: 'Elena', content: 'Edited bio', depart_portrait: { url: '/user/images/N/deleted.jpg' }, depart_speaker_id: 'old-spk' },
        draftNewEntry: null, aiDraftState: null,
    };
    renderCardsTab({
        bodyEl: cardBody, store: cardStore, toast: () => {}, voices: null,
        painter: { getCardPortrait: (c) => c.depart_portrait || null },
        continuity: null, onSaveBook: async () => ({ stamp: 'b2' }), onSaveMeta: async () => ({}), state: cardState,
    });
    assert.match(cardBody.innerHTML, /fresh\.jpg/, 'card editor must display fresh portrait over stale draft');
    assert.equal(cardBody.innerHTML.includes('deleted.jpg'), false);
    await saveClick();
    assert.equal(cardStore.state.session.bookData.entries[0].depart_portrait?.url, '/user/images/N/fresh.jpg');
    assert.equal(cardStore.state.session.bookData.entries[0].depart_speaker_id, undefined, 'stale draft must not resurrect detached speaker ID');
});

test('Round 2 Track B: continuity tail-delete fact survival, inspectJsonText/no-zombie-block, editPassage no-op guard, and tools checkbox/inline sync', async () => {
    const {
        inspectJsonText, readContinuity, parseMemoryOutput, sanitizeRecapProse,
        invalidateRange, currentFacts, setFact,
    } = await import('../shared/lib/memory.js');
    const { createPassageActions } = await import('../web/js/passage-actions.js');
    const { createTools } = await import('../web/js/tools.js');

    // 1. Structural tail-delete preserves pinned facts & suppressions; fork truncation drops future pins
    const meta = {
        continuityVersion: 1,
        memories: [{ id: 'm0', from: 0, to: 5, text: 'Clara injured her wrist.', changes: [{ subject: 'Clara', field: 'condition', value: 'sprained wrist' }] }],
        factEdits: [
            { subject: 'Brass key', field: 'holder', value: 'Alex', at: 9 },
            { subject: 'Clara', field: 'condition', value: '', at: 5 },
        ],
    };
    invalidateRange(meta, 9, 9, true); // delete final passage 9 (length 10 -> 9)
    assert.equal(meta.factEdits.length, 2, 'deleting last passage must preserve tail pins & suppressions');
    assert.equal(meta.factEdits[0].at, 8);
    assert.equal(currentFacts(meta).find(f => f.subject === 'Clara')?.value, '', 'suppressed auto fact must not resurrect');
    invalidateRange(meta, 7, 7, false); // fork at passage 6 (length 7)
    assert.deepEqual(meta.factEdits.map(f => f.subject), ['Clara'], 'fork must drop future pin at 8 while keeping earlier suppression at 5');

    // 2. inspectJsonText rejects preamble/truncated/labeled JSON while preserving literary brackets & unwrapping summary JSON
    const ev = 'Clara held the brass key at the dock.';
    assert.equal(readContinuity('Here is the JSON:\n{"foo": "bar", "items": [1, 2]}', ev, parseMemoryOutput).text, '');
    assert.equal(readContinuity('JSON:\n{"title": "Dock", "memory": "...', ev, parseMemoryOutput).text, '');
    const badLabels = readContinuity('Title: {"bad":"title"}\nMemory: Clara held the key.\nKeys: Clara, key\nArc: {"bad":"arc"}', ev, parseMemoryOutput);
    assert.equal(badLabels.text, 'Clara held the key.');
    assert.equal(badLabels.title, undefined);
    assert.equal(badLabels.arc, '');
    assert.equal(sanitizeRecapProse('Here is the summary: {"foo":"bar"}'), '');
    assert.equal(sanitizeRecapProse('Here is the summary:\n{"summary":"Clara kept the key."}'), 'Clara kept the key.');
    const literary = 'Clara checked note [1] beside [the key] and whispered {softly}.';
    assert.equal(inspectJsonText(literary).isJson, false);
    assert.equal(sanitizeRecapProse(literary), literary);
    assert.equal(readContinuity(`Memory: ${literary}`, ev, parseMemoryOutput).text, literary);

    // 3. changes-only continuity JSON must never save a zombie (Empty) block; fact edit preserves block anchor
    const contStore = createStore({ storage: null });
    const lines = [{ chat_metadata: { integrity: 'c1', depart: { title: 'Dock', memories: [], factEdits: [] } } }];
    for (let i = 0; i < 16; i++) lines.push({ is_user: i % 2 === 1, mes: 'Clara inspects the brass key at the dock.' });
    contStore.beginSession({ avatar: 'A.png', file: 'Dock', lines });
    const cont = createContinuityController({
        store: contStore, toast: () => {}, persistStory: async () => ({ stamp: 's1' }), persistBook: async () => {},
        runFaithfulHelper: async () => '{"changes":[{"subject":"Clara","field":"holder","value":"brass key"}]}',
    });
    assert.equal(await cont.catchUpMemories({ maxBlocks: 1 }), 0);
    assert.equal(contStore.getMeta().memories.length, 0, 'changes-only JSON must not create zombie empty memory block');
    // Fact hide/edit via renderFactsEditor preserves the governed Block 1 fact's `at` instead of stamping tail index
    contStore.getMeta().memories.push({ id: 'm0', from: 0, to: 5, text: 'Clara injured her wrist.', changes: [{ subject: 'Clara', field: 'condition', value: 'sprained wrist' }] });
    let hideClick = null;
    cont.renderFactsEditor({
        innerHTML: '',
        querySelector: () => ({ value: 'condition', hidden: true, addEventListener() {}, focus() {} }),
        querySelectorAll: (sel) => (sel === '[data-fact-hide]' ? [{ dataset: { factHide: '0' }, addEventListener: (_e, fn) => { hideClick = fn; } }] : []),
    });
    await hideClick();
    assert.equal(contStore.getMeta().factEdits[0].at, 5, 'hiding Block 1 auto fact must anchor at 5, not tail index 15');
    setFact(contStore.getMeta(), 'Brass key', 'holder', 'Alex', 15);
    assert.equal(contStore.getMeta().factEdits.find(f => f.subject === 'Brass key')?.at, 15);

    // 4. editPassage no-op (unchanged text) preserves archived memories without persisting
    let persisted = 0, invalidated = 0, rendered = 0;
    const editStore = createStore({ storage: null });
    editStore.beginSession({
        avatar: 'A.png', file: 'EditNoop',
        lines: [{ chat_metadata: { depart: { memories: [{ id: 'm0', from: 0, to: 0, text: 'Intact memory.' }] } } }, { is_user: false, mes: 'Same prose.' }],
    });
    editStore.state.session.editingPassage = 0;
    const pa = createPassageActions({
        store: editStore, toast: () => {}, openModal: () => {}, closeModal: () => {},
        persistCurrentStory: async () => { persisted++; },
        cancelBackgroundWork: () => {},
        getDeps: () => ({ continuity: { invalidateOnEdit: () => { invalidated++; } }, renderAll: () => { rendered++; } }),
    });
    await pa.editPassage(0, 'Same prose.');
    assert.equal(persisted, 0);
    assert.equal(invalidated, 0);
    assert.equal(rendered, 1);
    assert.equal(editStore.state.session.editingPassage, null);
    assert.equal(editStore.getMeta().memories[0].text, 'Intact memory.');

    // 5. tools.js: checkbox focus does not block Memory rerender; open #addFactForm syncs pending status inline
    const tStore = createStore({ storage: null });
    tStore.beginSession({ avatar: 'A.png', file: 'MemSync', lines: [{ chat_metadata: { depart: { memories: [] } } }, { is_user: false, mes: 'One.' }] });
    tStore.state.ui.toolsOpen = true;
    tStore.state.ui.toolsTab = 'memory';
    let pendingCount = 1;
    const pendingEl = { textContent: 'Up to date' };
    const catchBtn = { textContent: 'Catch up memories', disabled: false, addEventListener() {} };
    let addFactOpen = false;
    const fakeCheckbox = { tagName: 'INPUT', type: 'checkbox' };
    const tBody = {
        innerHTML: '',
        contains: (el) => el === fakeCheckbox,
        querySelector(sel) {
            if (sel === '#addFactForm:not([hidden]), #picCardForm:not([hidden])') return addFactOpen ? {} : null;
            if (sel === '#memPendingStatus') return pendingEl;
            if (sel === '#btnCatchUpMem') return catchBtn;
            if (sel === '#btnUpdateSum' || sel === '#btnRebuildMem') return { addEventListener() {}, disabled: false };
            return null;
        },
        querySelectorAll: () => [],
    };
    const tools = createTools({
        sheetEl: { hidden: false, querySelector: () => null },
        tabsEl: { querySelectorAll: () => [] },
        bodyEl: tBody,
        store: tStore, api: {}, toast: () => {}, openModal: () => {}, voices: null, painter: null,
        continuity: { pendingMemoryCount: () => pendingCount, memoryBusy: false, renderFactsEditor: () => {} },
        onSaveMeta: async () => {}, onSaveBook: async () => {}, onSaveSettings: async () => {},
        onRefreshModels: async () => {}, onSwitchModel: async () => {},
    });
    await withMockGlobals({ document: { activeElement: fakeCheckbox } }, async () => {
        tools.render({ preserveActiveForm: true });
        assert.match(tBody.innerHTML, /1 block pending/, 'checkbox focus must not block Memory tab rerender');
        addFactOpen = true;
        pendingCount = 2;
        tBody.innerHTML = '<div id="keep-open-form"></div>';
        tools.render({ preserveActiveForm: true });
        assert.equal(tBody.innerHTML, '<div id="keep-open-form"></div>', 'open #addFactForm must not be wiped');
        assert.equal(pendingEl.textContent, '2 blocks pending');
        assert.equal(catchBtn.textContent, 'Catch up memories (2)');
    });
});

test('Modular painter pipeline: species Picture Cards via member Story Cards, post-LLM shownPictureCards, ref ordering, portrait cards, assemblePaintPrompt & long World Rules regexes', async () => {
    const { shownPictureCards, assemblePaintPrompt, refTags } = await import('../shared/lib/pictures.js');
    const { normalizeWorldRules, PAINTER_REGEX_LIMITS } = await import('../shared/lib/world-rules.js');
    const { isValidRegex } = await import('../web/js/world-rules-model.js');

    // 1. normalizeWorldRules & UI isValidRegex preserve realistic long painter regexes (>400 chars, >20 plural ?)
    const longOthers = '\\b(?:' + Array.from({ length: 30 }, (_, i) => `species${i}s?`).join('|') + ')\\b';
    const boundedStrip = '\\b(ears?)\\b[^,.;]{0,60}?\\b(?:perked?|droop(?:s|ed|ing)?)\\b(?:\\s+(?:and|flat|down|against|the|sides?|of|his|head)){0,8}';
    const richPack = normalizeWorldRules({
        enabled: true,
        name: 'Lantern Realms',
        painter: {
            lorasFile: 'loras.json',
            subjectNoun: 'hearth-sprite',
            othersPattern: longOthers,
            detailTriggers: [
                {
                    pattern: '\\bears?\\b[^.;]{0,80}?\\b(?:stand(?:s|ing)?|perk(?:s|ed|ing)?|rais(?:e|ed|es|ing))\\b[^.;]{0,30}?\\bup(?:ward|right)?\\b|\\b(?:perked(?:[- ]up)?|upright|raised)\\s+(?:(?:big|large|wide|pointed),?\\s+){0,2}ears\\b',
                    hint: 'with ears standing straight up',
                },
            ],
            poseStates: [
                { id: 'up', trigger: 'with ears standing straight up', stripPattern: boundedStrip, editPrompt: 'Lift {who} ears.' },
            ],
        },
    });
    assert.equal(richPack.painter.othersPattern, longOthers, 'normalizeWorldRules must preserve long othersPattern up to 2400 chars');
    assert.equal(richPack.painter.detailTriggers?.length, 1, 'detailTriggers with plural ? suffixes must not be stripped');
    assert.equal(richPack.painter.poseStates?.[0]?.stripPattern, boundedStrip, 'bounded poseState stripPattern must be preserved');
    assert.equal(isValidRegex(longOthers, { maxLen: PAINTER_REGEX_LIMITS.othersPattern, flags: 'i' }), true);
    assert.equal(isValidRegex(boundedStrip, { maxLen: PAINTER_REGEX_LIMITS.poseStripPattern, flags: 'i' }), true);

    // 2. assemblePaintPrompt trims ONLY body, never chopping hints or [ref: ...] tags
    const longBody = 'A busy lantern courtyard fills with rain. '.repeat(90);
    const assembled = assemblePaintPrompt({
        stylePrefix: 'Cinematic film still',
        body: longBody,
        hints: ['sprA, Pipkin the sprite', 'the puffling is a tiny fluffy creature'],
        refs: ['[ref: Alex = user/images/N/alex.jpg]', '[ref: Milo = user/images/N/milo.jpg]'],
        maxLen: 600,
    });
    assert.ok(assembled.length <= 600);
    assert.ok(assembled.includes('sprA, Pipkin the sprite'), 'hints must never be truncated');
    assert.ok(assembled.includes('[ref: Alex = user/images/N/alex.jpg]'), 'first ref tag must survive intact');
    assert.ok(assembled.includes('[ref: Milo = user/images/N/milo.jpg]'), 'last ref tag must survive intact');

    // 3. shownPictureCards matches member names & prevents unrelated cards from leaking
    const picCards = [
        { id: 'puffling', name: 'Puffling', keys: ['puffling', 'pufflings'], looks: 'tiny round fluffy creature with a pug nose', note: 'the puffling is a tiny fluffy guinea-pig-like creature' },
        { id: 'pipkin', name: 'Pipkin', keys: ['pipkin'], named: true, looks: 'small bald hearth-sprite with huge ears', note: 'sprA, Pipkin the hearth-sprite' },
        { id: 'dragon', name: 'Drake', keys: ['drake'], looks: 'scaled winged wyrm', note: 'drake scale note' },
    ];
    const shown = shownPictureCards(picCards, 'Alex smiles as Pipkin pats Milo by the stove.', { members: { Puffling: ['Milo'] } });
    assert.deepEqual(shown.map(c => c.name), ['Pipkin', 'Puffling'], 'member name Milo must activate Puffling card while absent Drake stays out');

    // 4. refTags orders player first, Story-Card-only portraits next, and deferred named Picture Card portraits last
    const orderedRefs = refTags('Pipkin waves at Alex and Milo.', [
        { name: 'Pipkin', url: 'user/images/N/pipkin.jpg', deferred: true },
        { name: 'Milo', url: 'user/images/N/milo.jpg', deferred: false },
        { name: 'Alex', url: 'user/images/N/alex.jpg', first: true },
    ], 4);
    assert.deepEqual(orderedRefs, [
        '[ref: Alex = user/images/N/alex.jpg]',
        '[ref: Milo = user/images/N/milo.jpg]',
        '[ref: Pipkin = user/images/N/pipkin.jpg]',
    ]);

    // 5. End-to-end paintPassage & paintPortrait: member Story Cards trigger species Picture Card for BOTH LLM & final prompt,
    //    short Story Card keys ("rat") don't substring-match ("grateful"), and playerLooks stays prioritized
    const store = createStore({ storage: null });
    store.state.rawSettings = { pictureCards: picCards, userName: 'Alex' };
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Courtyard',
        character: { name: 'Narrator' },
        book: 'Chat Book Courtyard',
        bookData: {
            entries: {
                0: { uid: 0, comment: 'Milo', key: ['Milo', 'rat'], depart_type: 'character', depart_looks: 'mahogany puffling with amber eyes', content: 'Milo is a mahogany puffling.', depart_portrait: { url: 'user/images/Narrator/milo.jpg' } },
                1: { uid: 1, comment: 'Pipkin', key: ['Pipkin'], depart_type: 'character', depart_looks: '', content: 'Pipkin is a loyal hearth-sprite with long biography history.', depart_portrait: { url: 'user/images/Narrator/pipkin.jpg' } },
                2: { uid: 2, comment: 'Kitchen', key: ['kitchen'], depart_type: 'location', depart_looks: 'stone hearth and copper pots', content: 'The manor kitchen.' },
                3: { uid: 3, comment: 'Stray Rodent', key: ['rat'], depart_type: 'character', depart_looks: 'grey cellar rodent', content: 'A cellar rodent.' },
                4: { uid: 4, comment: 'Warden', key: ['Warden'], depart_type: 'character', depart_looks: 'tall cloaked watchman outside', content: 'The gate watchman.' },
            },
        },
        lines: [
            {
                chat_metadata: {
                    depart: {
                        playerName: 'Alex',
                        playerLooks: 'young adult with neat platinum-blonde hair and dark coat',
                        portraits: { player: { url: 'user/images/Narrator/alex.jpg' } },
                        worldRules: richPack,
                    },
                },
            },
            { is_user: false, mes: 'Earlier outside the gate, the Warden waved a lantern in the fog.' },
            { is_user: false, mes: 'You step gratefully into the warm kitchen. Pipkin bows with ears standing straight up, while Milo nudges your boots.' },
        ],
    });
    const helperCalls = [];
    const paintCalls = [];
    const painter = createPainterController({
        store,
        api: {
            paintPing: async () => ({ available: true }),
            paintStart: async (body) => { paintCalls.push(body); return { job: 'j-mod-1' }; },
            paintStatus: async () => ({ phase: 'done', endedAt: Date.now(), results: [{ id: 'r1', url: 'user/images/Narrator/depart-mod-1.jpg', seed: 11 }] }),
            paintCancel: async () => ({}),
            deleteImage: async () => ({}),
        },
        toast: () => {},
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async (req) => {
            helperCalls.push(req);
            return 'In the warm stone kitchen, Alex, a young adult with neat platinum-blonde hair in a dark coat, smiles down at Pipkin while Milo, a mahogany puffling, nudges his boots.';
        },
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });

    await painter.paintPassage(1);
    assert.equal(helperCalls.length, 1);
    assert.ok(helperCalls[0].prompt.includes('neat platinum-blonde hair'), 'LLM prompt must include playerLooks');
    assert.ok(helperCalls[0].prompt.includes('Puffling: tiny round fluffy creature'), 'LLM prompt must include species Picture Card triggered via Milo Story Card');
    assert.equal(helperCalls[0].prompt.includes('Stray Rodent'), false, 'whole-word matching must NOT trigger "rat" on "gratefully"');
    assert.equal(helperCalls[0].prompt.includes('Warden:'), false, 'absent character from earlier passage must not leak into current scene looks');
    assert.equal(helperCalls[0].prompt.includes('sprA'), false, 'raw LoRA trigger notes should not clutter LLM prompt');

    assert.equal(paintCalls.length, 1);
    const sentPrompt = paintCalls[0].items[0].prompt;
    assert.ok(sentPrompt.includes('sprA, Pipkin the hearth-sprite'), 'final painter prompt must include named Picture Card hint');
    assert.ok(sentPrompt.includes('the puffling is a tiny fluffy guinea-pig-like creature'), 'final painter prompt must include species Picture Card note via shownPictureCards');
    assert.ok(sentPrompt.includes('with ears standing straight up'), 'final painter prompt must include matched detailTrigger hint');
    assert.ok(sentPrompt.indexOf('[ref: Alex =') < sentPrompt.indexOf('[ref: Milo ='), 'player ref must precede Story Card ref');
    assert.ok(sentPrompt.indexOf('[ref: Milo =') < sentPrompt.indexOf('[ref: Pipkin ='), 'Story-Card-only ref must precede deferred named Picture Card ref');

    // paintPortrait on Pipkin (empty depart_looks) must use Pipkin Picture Card looks + note instead of raw biography
    await painter.paintPortrait(1, () => {});
    assert.equal(paintCalls.length, 2);
    const portPrompt = paintCalls[1].items[0].prompt;
    assert.ok(portPrompt.includes('small bald hearth-sprite with huge ears'), 'paintPortrait must pull matched Picture Card looks');
    assert.ok(portPrompt.includes('sprA, Pipkin the hearth-sprite'), 'paintPortrait must include matched Picture Card hint');
    assert.equal(portPrompt.includes('long biography history'), false, 'paintPortrait must not dump raw biography when Picture Card exists');
});
