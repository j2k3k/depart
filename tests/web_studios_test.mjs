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
import { applyGuidedNoteToPrompt, extractRefTags } from '../shared/lib/pictures.js';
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

function makeHtmlContainer(initialTag = 'div') {
    const decodeHtml = (s) => String(s || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    const toCamel = (s) => s.replace(/-([a-z0-9])/gi, (_, c) => c.toUpperCase());

    const makeNode = (tag = 'div', attrs = new Map(), inner = '') => {
        const listeners = new Map();
        const classes = new Set(String(attrs.get('class') || '').split(/\s+/).filter(Boolean));
        const dataset = {};
        for (const [k, v] of attrs) {
            if (k.startsWith('data-')) dataset[toCamel(k.slice(5))] = v;
        }
        const tagUpper = String(tag || 'div').toUpperCase();
        let initialVal = attrs.has('value') ? attrs.get('value') : '';
        if (tagUpper === 'TEXTAREA') {
            initialVal = decodeHtml(inner);
        } else if (tagUpper === 'SELECT') {
            const selOpt = /<option\b([^>]*)>/gi;
            let firstVal = '';
            let pickedVal = null;
            let om;
            while ((om = selOpt.exec(inner)) !== null) {
                const rawA = om[1] || '';
                const vm = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(rawA);
                const ov = vm ? decodeHtml(vm[1] ?? vm[2] ?? vm[3] ?? '') : '';
                if (!firstVal && vm) firstVal = ov;
                if (/\bselected\b/i.test(rawA)) { pickedVal = ov; break; }
            }
            initialVal = pickedVal !== null ? pickedVal : firstVal;
        }

        let _html = inner;
        let _parsed = null;
        const children = [];
        const node = {
            tagName: tagUpper,
            id: attrs.get('id') || '',
            type: attrs.get('type') || '',
            value: initialVal,
            checked: attrs.has('checked'),
            disabled: attrs.has('disabled'),
            open: attrs.has('open'),
            hidden: attrs.has('hidden'),
            isConnected: true,
            style: {},
            dataset,
            children,
            files: [],
            selectionStart: 0,
            selectionEnd: 0,
            textContent: decodeHtml(inner.replace(/<[^>]*>/g, '')),
            classList: {
                add: (...cs) => cs.forEach(c => { if (c) classes.add(c); }),
                remove: (...cs) => cs.forEach(c => classes.delete(c)),
                toggle: (c, force) => {
                    const next = force === undefined ? !classes.has(c) : Boolean(force);
                    if (next) classes.add(c);
                    else classes.delete(c);
                    return next;
                },
                contains: (c) => classes.has(c),
            },
            get className() { return [...classes].join(' '); },
            set className(v) {
                classes.clear();
                for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
            },
            get innerHTML() { return _html; },
            set innerHTML(v) {
                _html = String(v ?? '');
                _parsed = null;
                children.length = 0;
            },
            getAttribute(name) {
                if (name === 'id') return node.id || null;
                if (name === 'class') return node.className || null;
                if (name.startsWith('data-')) {
                    const k = toCamel(name.slice(5));
                    return Object.hasOwn(dataset, k) ? String(dataset[k]) : null;
                }
                return attrs.has(name) ? attrs.get(name) : null;
            },
            hasAttribute(name) {
                if (name === 'id') return Boolean(node.id);
                if (name === 'disabled') return Boolean(node.disabled);
                if (name === 'hidden') return Boolean(node.hidden);
                if (name === 'checked') return Boolean(node.checked);
                if (name === 'open') return Boolean(node.open);
                if (name.startsWith('data-')) return Object.hasOwn(dataset, toCamel(name.slice(5)));
                return attrs.has(name);
            },
            setAttribute(name, val) {
                const s = String(val ?? '');
                attrs.set(name, s);
                if (name === 'id') node.id = s;
                else if (name === 'class') node.className = s;
                else if (name === 'disabled') node.disabled = true;
                else if (name === 'hidden') node.hidden = true;
                else if (name.startsWith('data-')) dataset[toCamel(name.slice(5))] = s;
            },
            removeAttribute(name) {
                attrs.delete(name);
                if (name === 'disabled') node.disabled = false;
                else if (name === 'hidden') node.hidden = false;
                else if (name === 'src') node._scrubbedSrc = true;
                else if (name.startsWith('data-')) delete dataset[toCamel(name.slice(5))];
            },
            addEventListener(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(fn);
            },
            removeEventListener(ev, fn) {
                const list = listeners.get(ev);
                if (list) listeners.set(ev, list.filter(f => f !== fn));
            },
            async emit(ev, extra = {}) {
                const eventObj = {
                    target: node,
                    currentTarget: node,
                    preventDefault() { this.defaultPrevented = true; },
                    stopPropagation() { this.propagationStopped = true; },
                    ...extra,
                };
                const list = [...(listeners.get(ev) || [])];
                for (const fn of list) await fn(eventObj);
                return eventObj;
            },
            click() { return node.emit('click'); },
            append(...items) {
                for (const it of items) {
                    if (it && typeof it === 'object') { it.parentElement = node; children.push(it); }
                }
            },
            appendChild(it) { node.append(it); return it; },
            prepend(...items) {
                for (let i = items.length - 1; i >= 0; i--) {
                    const it = items[i];
                    if (it && typeof it === 'object') { it.parentElement = node; children.unshift(it); }
                }
            },
            replaceChildren(...items) {
                children.length = 0;
                _html = '';
                _parsed = null;
                node.append(...items);
            },
            remove() { node.isConnected = false; },
            focus() { node._focused = true; },
            select() { node._selected = true; },
            scrollIntoView() { node._scrolled = true; },
            setSelectionRange(a, b) { node.selectionStart = a; node.selectionEnd = b; },
            checkValidity: () => true,
            reportValidity: () => true,
            closest: () => null,
            _ensureParsed() {
                if (_parsed) return _parsed;
                _parsed = [];
                if (!_html) return _parsed;
                const tagRe = /<([a-z][a-z0-9-]*)(\s[^>]*?)?(\/?)>/gi;
                const voidTags = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source']);
                let m;
                while ((m = tagRe.exec(_html)) !== null) {
                    const tName = m[1].toLowerCase();
                    const rawAttrs = m[2] || '';
                    const selfClose = Boolean(m[3]) || voidTags.has(tName);
                    const attrMap = new Map();
                    const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
                    let am;
                    while ((am = attrRe.exec(rawAttrs)) !== null) {
                        const k = am[1].toLowerCase();
                        const v = am[2] ?? am[3] ?? am[4] ?? '';
                        attrMap.set(k, decodeHtml(v));
                    }
                    let innerText = '';
                    if (!selfClose && (tName === 'select' || tName === 'textarea' || tName === 'button' || tName === 'span' || tName === 'small' || tName === 'strong' || tName === 'div' || tName === 'option' || tName === 'details')) {
                        const closeIdx = _html.indexOf(`</${tName}>`, tagRe.lastIndex);
                        if (closeIdx !== -1) innerText = _html.slice(tagRe.lastIndex, closeIdx);
                    }
                    _parsed.push(makeNode(tName, attrMap, innerText));
                }
                return _parsed;
            },
            querySelectorAll(sel) {
                const parts = String(sel || '').split(',').map(s => s.trim()).filter(Boolean);
                const pool = [];
                const seen = new Set();
                const collect = (n) => {
                    for (const c of n.children) {
                        if (!seen.has(c)) { seen.add(c); pool.push(c); collect(c); }
                    }
                    for (const p of n._ensureParsed()) {
                        if (!seen.has(p)) { seen.add(p); pool.push(p); }
                    }
                };
                collect(node);
                const matchSingle = (el, single) => {
                    const tokens = single.trim().split(/\s+/);
                    const targetSel = tokens[tokens.length - 1];
                    const stripped = targetSel.replace(/\[[^\]]*\]/g, '');
                    const tagM = /^([a-z][a-z0-9-]*)/i.exec(stripped);
                    if (tagM && el.tagName !== tagM[1].toUpperCase()) return false;
                    for (const idM of stripped.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
                        if (el.id !== idM[1]) return false;
                    }
                    for (const clsM of stripped.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
                        if (!el.classList.contains(clsM[1])) return false;
                    }
                    for (const attrM of targetSel.matchAll(/\[([a-zA-Z0-9_-]+)(?:(\^?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)) {
                        const an = attrM[1];
                        const op = attrM[2];
                        const av = attrM[3] ?? attrM[4] ?? attrM[5];
                        if (!op) {
                            if (!el.hasAttribute(an)) return false;
                        } else if (op === '=') {
                            if (el.getAttribute(an) !== av) return false;
                        } else if (op === '^=') {
                            if (!String(el.getAttribute(an) || '').startsWith(av)) return false;
                        }
                    }
                    return true;
                };
                return pool.filter(el => parts.some(p => matchSingle(el, p)));
            },
            querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
        };
        return node;
    };

    return makeNode(initialTag);
}

test('help.js bootHelpPage, initFaqAndCopy, and copyText fallback', async () => {
    const mountEl = makeHtmlContainer('div');
    mountEl.id = 'setupWizardMount';
    const setupSection = makeHtmlContainer('section');
    setupSection.id = 'setup';
    const faqSearch = makeHtmlContainer('input');
    faqSearch.id = 'faqSearch';
    const faqCategories = makeHtmlContainer('div');
    faqCategories.id = 'faqCategories';
    const catAll = makeHtmlContainer('button');
    catAll.dataset.faqCat = 'all';
    const catVoices = makeHtmlContainer('button');
    catVoices.dataset.faqCat = 'voices';
    faqCategories.append(catAll, catVoices);
    const faqCount = makeHtmlContainer('span');
    faqCount.id = 'faqCount';
    const faqEmpty = makeHtmlContainer('div');
    faqEmpty.id = 'faqEmpty';
    const btnFaqReset = makeHtmlContainer('button');
    btnFaqReset.id = 'btnFaqReset';
    const aboutFooterVer = makeHtmlContainer('span');
    aboutFooterVer.id = 'aboutFooterVer';
    const metaTheme = { content: '', setAttribute(k, v) { if (k === 'content') this.content = v; } };

    const makeFaqItem = (cat, keywords, text) => {
        const it = makeHtmlContainer('details');
        it.dataset.cat = cat;
        it.dataset.keywords = keywords;
        it.textContent = text;
        it.hidden = false;
        return it;
    };
    const faqItems = [
        makeFaqItem('general', 'quickstart', 'How do I start playing?'),
        makeFaqItem('voices', 'kokoro speech', 'How do I install Kokoro?'),
        makeFaqItem('painting', 'forge flux', 'How do I set up Scene Painting?'),
    ];

    const insertedWraps = [];
    const preEl = makeHtmlContainer('pre');
    preEl.textContent = '  node bin/depart.mjs doctor  ';
    preEl.parentElement = { classList: { contains: () => false } };
    preEl.parentNode = {
        insertBefore(wrap) {
            insertedWraps.push(wrap);
            preEl.parentElement = wrap;
        },
    };

    const docListeners = new Map();
    const appendedBodyNodes = [];
    let execCopyCalls = 0;
    const fakeDoc = {
        hidden: false,
        documentElement: { dataset: {}, style: {} },
        body: {
            classList: { toggle() {} },
            appendChild(n) { appendedBodyNodes.push(n); return n; },
        },
        getElementById(id) {
            if (id === 'setupWizardMount') return mountEl;
            if (id === 'setup') return setupSection;
            if (id === 'faqSearch') return faqSearch;
            if (id === 'faqCategories') return faqCategories;
            if (id === 'faqCount') return faqCount;
            if (id === 'faqEmpty') return faqEmpty;
            if (id === 'btnFaqReset') return btnFaqReset;
            if (id === 'aboutFooterVer') return aboutFooterVer;
            return null;
        },
        querySelector(sel) {
            if (sel === 'meta[name="theme-color"]') return metaTheme;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === '.dep-faq-item') return faqItems;
            if (sel === '.dep-help-card pre') return [preEl];
            return [];
        },
        createElement(tag) { return makeHtmlContainer(tag); },
        execCommand(cmd) {
            if (cmd === 'copy') { execCopyCalls++; return true; }
            return false;
        },
        addEventListener(ev, fn) {
            if (!docListeners.has(ev)) docListeners.set(ev, []);
            docListeners.get(ev).push(fn);
        },
        removeEventListener() {},
    };
    const copiedViaClipboard = [];
    let failClipboard = false;
    const fakeNav = {
        clipboard: {
            async writeText(t) {
                if (failClipboard) throw new Error('clipboard denied');
                copiedViaClipboard.push(t);
            },
        },
    };
    const fakeWin = {
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
    };
    const fakeFetch = async (url) => {
        if (String(url).includes('/__gate/status')) {
            return new Response(JSON.stringify({ gate: false, locked: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ version: '0.1.11', user: { handle: 'friend', isAdmin: false } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    };

    await withMockGlobals({
        document: fakeDoc,
        window: fakeWin,
        navigator: fakeNav,
        location: { search: '?step=voices', hash: '', replace() {} },
        fetch: fakeFetch,
        BroadcastChannel: undefined,
        localStorage: null,
    }, async () => {
        await import('../web/js/help.js');
        await new Promise(r => setTimeout(r, 25));

        assert.equal(aboutFooterVer.textContent, 'v0.1.11');
        assert.equal(faqCount.textContent, '3 common questions');
        assert.equal(faqEmpty.hidden, true);

        // Search filter
        faqSearch.value = 'kokoro';
        await faqSearch.emit('input');
        assert.equal(faqItems[0].hidden, true);
        assert.equal(faqItems[1].hidden, false);
        assert.equal(faqItems[2].hidden, true);
        assert.equal(faqCount.textContent, 'Showing 1 of 3 questions');
        assert.equal(faqEmpty.hidden, true);

        // Zero-match shows empty notice
        faqSearch.value = 'nonexistent-term';
        await faqSearch.emit('input');
        assert.equal(faqCount.textContent, 'Showing 0 of 3 questions');
        assert.equal(faqEmpty.hidden, false);

        // Reset button clears search and restores all items
        await btnFaqReset.click();
        assert.equal(faqSearch.value, '');
        assert.equal(faqCount.textContent, '3 common questions');
        assert.equal(faqItems.every(it => !it.hidden), true);

        // Category filter toggles active class & aria-pressed
        await faqCategories.emit('click', { target: { closest: (s) => (s === '[data-faq-cat]' ? catVoices : null) } });
        assert.equal(catVoices.classList.contains('is-active'), true);
        assert.equal(catVoices.getAttribute('aria-pressed'), 'true');
        assert.equal(faqItems[1].hidden, false);
        assert.equal(faqItems[0].hidden, true);
        assert.equal(faqCount.textContent, 'Showing 1 of 3 questions');

        // Document click on [data-jump-step] scrolls setup section
        let jumpedDefaultPrevented = false;
        const jumpBtn = { dataset: { jumpStep: 'painting' } };
        for (const fn of docListeners.get('click') || []) {
            fn({
                preventDefault() { jumpedDefaultPrevented = true; },
                target: { closest: (s) => (s === '[data-jump-step]' ? jumpBtn : null) },
            });
        }
        assert.equal(jumpedDefaultPrevented, true);
        assert.equal(setupSection._scrolled, true);

        // Document click on [data-copy-text] uses clipboard API and updates label
        const copyBtn = makeHtmlContainer('button');
        copyBtn.textContent = 'Copy';
        copyBtn.dataset.copyText = 'node bin/depart.mjs start';
        for (const fn of docListeners.get('click') || []) {
            fn({
                preventDefault() {},
                target: { closest: (s) => (s === '[data-copy-text]' ? copyBtn : null) },
            });
        }
        await new Promise(r => setTimeout(r, 10));
        assert.deepEqual(copiedViaClipboard, ['node bin/depart.mjs start']);
        assert.equal(copyBtn.textContent, 'Copied');
        clearTimeout(copyBtn._copyTimer);

        // Wrapped .dep-help-card pre gets Copy button; rejecting clipboard falls back to execCommand('copy')
        assert.equal(insertedWraps.length, 1);
        const wrap = insertedWraps[0];
        assert.equal(wrap.className, 'dep-code-wrap');
        const preCopyBtn = wrap.children.find(c => c.tagName === 'BUTTON');
        assert.ok(preCopyBtn, 'pre block must get an auto-wrapped Copy button');
        failClipboard = true;
        await preCopyBtn.click();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(execCopyCalls, 1, 'clipboard failure must fall back to textarea + execCommand copy');
        assert.equal(appendedBodyNodes.at(-1)?.value, 'node bin/depart.mjs doctor');
        assert.equal(preCopyBtn.textContent, 'Copied');
        clearTimeout(preCopyBtn._copyTimer);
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
    assert.equal(winRoot.innerHTML.includes('id="hsTtsAppleModels"'), false, 'Windows Read Aloud setup must not show macOS-only Apple FoundationModels toggle');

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
    assert.equal(applyCalls[0].appleModels, undefined, 'Windows save-voices must not send appleModels');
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

    // Apple Silicon Read Aloud setup shows opt-in Apple FoundationModels checkbox (off by default) inside Advanced
    const macApplyCalls = [];
    const macRoot = makeFakeRoot();
    const macWiz = mountHelpSetup(macRoot, {
        initialStep: 'voices',
        api: {
            setAccountHandle: () => {},
            ping: async () => ({ version: '0.1.0', user: { handle: 'admin', isAdmin: true } }),
            status: async () => ({
                ok: true,
                detected: [],
                presets: [{ id: 'koboldcpp', label: 'KoboldCpp', backend: 'koboldcpp', host: '127.0.0.1', port: 5011, recommended: true }],
                hardware: { platform: 'darwin', arch: 'arm64', totalMemoryGB: 64 },
                current: { backend: 'koboldcpp', host: '127.0.0.1', port: 5011, model: '', modelsDir: './models', playerName: 'Traveler', connected: true },
                localFiles: { kcppBinaryFound: true, ggufCount: 1, ggufNames: ['Glistening-Gem'] },
                optional: { ttsBackend: 'mlx', ttsReady: true, painterProvider: 'none', painterReady: false },
                tts: { backend: 'mlx', endpoint: '', model: 'tts-1', defaultVoice: 'alloy', appleModels: false, appleHelpers: { cast: true, tone: true }, ready: true, mlx: { venvReady: true, voiceDesignReady: true, baseReady: true }, detected: [] },
                painter: { provider: 'none', endpoint: '', remoteModel: '', unloadLlm: false, ready: false, mfluxReady: false, detected: [] },
                gate: { enabled: false, port: 8001, tailscaleServe: false },
            }),
            downloadStatus: async () => ({ ok: true, download: { state: 'idle' } }),
            applyAddon: async (p) => { macApplyCalls.push(p); return { ok: true, tts: { ready: true, appleModels: Boolean(p.appleModels) } }; },
        },
    });
    await new Promise(r => setTimeout(r, 25));
    assert.ok(macRoot.innerHTML.includes('id="hsTtsAppleModels"'), 'Apple Silicon Read Aloud setup exposes opt-in Apple FoundationModels checkbox');
    assert.equal(/id="hsTtsAppleModels"[^>]*checked/.test(macRoot.innerHTML), false, 'Apple FoundationModels checkbox must be unchecked by default');
    assert.match(macRoot.innerHTML, /voice-cast, voice-tone/);
    await macRoot.click('[data-act]', 'save-voices');
    assert.equal(macApplyCalls.length, 1);
    assert.equal(macApplyCalls[0].appleModels, false, 'Apple Silicon save-voices sends appleModels: false by default');
    macWiz.destroy();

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

test('help.js F Gate: all 9 untested data-act actions, syncInputs, draft resets, and pollDownload/pollEngineLaunch', async () => {
    const { mountHelpSetup } = await import('../web/js/help.js');

    const intervals = new Map();
    let nextIntId = 1;
    const fakeSetInterval = (fn) => {
        const id = nextIntId++;
        intervals.set(id, fn);
        return id;
    };
    const fakeClearInterval = (id) => { intervals.delete(id); };
    const tickIntervals = async () => {
        for (const fn of [...intervals.values()]) await fn();
    };

    const makeBaseStatus = (overrides = {}) => ({
        ok: true,
        detected: [
            { backend: 'koboldcpp', host: '127.0.0.1', port: 5011, label: 'KoboldCpp', ok: true, isCurrent: true, activeModel: 'Gemma-31B' },
            { backend: 'openai-compat', host: '127.0.0.1', port: 11434, label: 'Ollama', ok: true, isCurrent: false, activeModel: 'qwen3:32b' },
        ],
        presets: [
            { id: 'koboldcpp', label: 'KoboldCpp', backend: 'koboldcpp', host: '127.0.0.1', port: 5011, recommended: true },
            { id: 'ollama', label: 'Ollama', backend: 'openai-compat', host: '127.0.0.1', port: 11434 },
            { id: 'lmstudio', label: 'LM Studio', backend: 'openai-compat', host: '127.0.0.1', port: 1234 },
            { id: 'llama-server', label: 'llama-server', backend: 'openai-compat', host: '127.0.0.1', port: 8080 },
        ],
        hardware: { platform: 'win32', arch: 'x64', totalMemoryGB: 32 },
        current: { backend: 'koboldcpp', host: '127.0.0.1', port: 5011, model: '', modelsDir: './models', playerName: 'Traveler', connected: true },
        api: {
            enabled: false,
            provider: 'openrouter',
            protocol: 'openai-chat',
            baseUrl: 'https://openrouter.ai/api/v1',
            hasApiKey: false,
            model: '',
            helperModel: '',
            maxContext: 32768,
            storyRoute: 'api',
            helperRoute: 'local',
            remoteTries: 'auto',
            privateHosts: ['192.168.1.50:11434', 'lan.ts.net'],
        },
        localFiles: { kcppBinaryFound: false, ggufCount: 0, ggufNames: [] },
        optional: { ttsBackend: 'none', ttsReady: false, painterProvider: 'none', painterReady: false },
        tts: { backend: 'none', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', defaultVoice: 'af_heart', ready: false, mlx: {}, detected: [] },
        painter: { provider: 'none', endpoint: 'http://127.0.0.1:7860', remoteModel: '', unloadLlm: true, ready: false, mfluxReady: false, detected: [] },
        gate: { enabled: false, port: 8001, tailscaleServe: false },
        engineLaunch: { state: 'idle' },
        ...overrides,
    });

    await withMockGlobals({
        setInterval: fakeSetInterval,
        clearInterval: fakeClearInterval,
        BroadcastChannel: undefined,
    }, async () => {
        // 1. Initial load failure -> rescan retries refreshStatus cleanly
        let failFirstStatus = true;
        let currentStatus = makeBaseStatus();
        let dlState = { state: 'idle' };
        const applyLlmCalls = [];
        const applyApiCalls = [];
        const probeLlmCalls = [];
        const probeApiCalls = [];
        const applyAddonCalls = [];
        const startDownloadCalls = [];
        let startEngineCalls = 0;
        let startEngineMode = 'already';
        let nextApplyApiBehavior = 'ok';
        let nextProbeApiBehavior = 'ok';
        let nextProbeLlmOk = true;
        let nextApplyPaintReady = true;

        const root = makeHtmlContainer('div');
        const wiz = mountHelpSetup(root, {
            initialStep: 'story',
            api: {
                setAccountHandle: () => {},
                ping: async () => ({ version: '0.1.11', user: { handle: 'admin', isAdmin: true } }),
                status: async () => {
                    if (failFirstStatus) { failFirstStatus = false; throw new Error('Host unreachable'); }
                    return structuredClone(currentStatus);
                },
                downloadStatus: async () => ({ ok: true, download: structuredClone(dlState) }),
                startDownload: async (p) => {
                    startDownloadCalls.push(p);
                    dlState = { state: 'running', label: p.target === 'koboldcpp' ? 'KoboldCpp' : p.modelId, received: 1048576, total: 10485760, pct: 10 };
                    return { ok: true, download: structuredClone(dlState) };
                },
                probeLlm: async (p) => {
                    probeLlmCalls.push(p);
                    return nextProbeLlmOk
                        ? { ok: true, activeModel: 'Gemma-31B-Q4' }
                        : { ok: false, error: 'Connection refused on 5012' };
                },
                applyLlm: async (p) => {
                    applyLlmCalls.push(p);
                    currentStatus.current = { ...currentStatus.current, backend: p.backend, host: p.host, port: p.port, modelsDir: p.modelsDir || currentStatus.current.modelsDir, playerName: p.playerName || currentStatus.current.playerName };
                    return { ok: true };
                },
                probeApi: async (p) => {
                    probeApiCalls.push(p);
                    if (nextProbeApiBehavior === 'suggested') {
                        throw Object.assign(new Error('Host not allowlisted'), { data: { suggestedHostPort: '10.0.0.9:11434' } });
                    }
                    if (nextProbeApiBehavior === 'fail') {
                        return { ok: false, error: 'Invalid API key' };
                    }
                    return {
                        ok: true,
                        models: [
                            { id: 'anthropic/claude-sonnet-4.6', name: 'Claude Sonnet', contextLength: 200000 },
                            { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', contextLength: 128000 },
                        ],
                    };
                },
                applyApi: async (p) => {
                    applyApiCalls.push(p);
                    if (nextApplyApiBehavior === 'suggested') {
                        nextApplyApiBehavior = 'ok';
                        throw Object.assign(new Error('Private host blocked'), { data: { suggestedHostPort: '10.0.0.5:11434' } });
                    }
                    if (nextApplyApiBehavior === '409') {
                        nextApplyApiBehavior = 'ok';
                        throw Object.assign(new Error('Concurrent setup edit'), { status: 409 });
                    }
                    currentStatus.api = {
                        ...currentStatus.api,
                        enabled: Boolean(p.enabled),
                        provider: p.provider || currentStatus.api.provider,
                        protocol: p.protocol || currentStatus.api.protocol,
                        baseUrl: p.baseUrl ?? currentStatus.api.baseUrl,
                        hasApiKey: Boolean(p.apiKey || (currentStatus.api.hasApiKey && !p.clearApiKey)),
                        model: p.model || '',
                        helperModel: p.helperModel || '',
                        maxContext: p.maxContext || 32768,
                        storyRoute: p.storyRoute || 'api',
                        helperRoute: p.helperRoute || 'local',
                        remoteTries: p.remoteTries || 'auto',
                    };
                    if (p.disableLocal) currentStatus.current.backend = 'none';
                    if (p.playerName) currentStatus.current.playerName = p.playerName;
                    return { ok: true };
                },
                startEngine: async () => {
                    startEngineCalls++;
                    if (startEngineMode === 'already') {
                        currentStatus.current.connected = true;
                        return { ok: true, alreadyRunning: true };
                    }
                    currentStatus.engineLaunch = { state: 'starting', pct: 35, stage: 'Loading layers' };
                    return { ok: true, engineLaunch: structuredClone(currentStatus.engineLaunch) };
                },
                probeAddon: async () => ({ ok: true, endpoint: 'http://127.0.0.1:7860', models: ['flux-dev'] }),
                applyAddon: async (p) => {
                    applyAddonCalls.push(p);
                    if (p.kind === 'painter') {
                        currentStatus.painter.provider = p.provider;
                        currentStatus.painter.endpoint = p.endpoint || '';
                        currentStatus.painter.ready = nextApplyPaintReady && p.provider !== 'none';
                        currentStatus.optional.painterProvider = p.provider;
                        currentStatus.optional.painterReady = currentStatus.painter.ready;
                        return { ok: true, painter: { ready: currentStatus.painter.ready } };
                    }
                    return { ok: true, tts: { ready: true } };
                },
            },
        });
        await new Promise(r => setTimeout(r, 20));
        assert.match(root.innerHTML, /Host unreachable/);

        // Rescan recovers from initial !data loadError
        await root.querySelector('[data-act="rescan"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.match(root.innerHTML, /1\. Your Name/);

        // 2. probe-story (success + failure) & syncInputs on local story fields
        root.querySelector('#hsPlayerName').value = 'Rowan';
        root.querySelector('#hsHost').value = '127.0.0.1';
        root.querySelector('#hsPort').value = '5012';
        root.querySelector('#hsModelsDir').value = './custom-models';
        await root.querySelector('[data-act="probe-story"]').click();
        assert.equal(probeLlmCalls.length, 1);
        assert.equal(probeLlmCalls[0].port, 5012);
        assert.equal(probeLlmCalls[0].modelsDir, './custom-models');
        assert.match(root.querySelector('[data-setup-msg]').innerHTML, /Connected \u2014 Gemma-31B-Q4/);

        nextProbeLlmOk = false;
        await root.querySelector('[data-act="probe-story"]').click();
        assert.match(root.querySelector('[data-setup-msg]').innerHTML, /Connection refused on 5012/);

        // 3. save-story (local mode) sends dirty playerName/host/port/modelsDir and advances to voices
        await root.querySelector('[data-act="save-story"]').click();
        assert.equal(applyLlmCalls.length, 1);
        assert.equal(applyLlmCalls[0].playerName, 'Rowan');
        assert.equal(applyLlmCalls[0].port, 5012);
        assert.equal(applyLlmCalls[0].modelsDir, './custom-models');
        assert.match(root.innerHTML, /2\. Read Aloud/);

        // 4. back from voices -> story (data-prev="story")
        await root.querySelector('[data-act="back"]').click();
        assert.match(root.innerHTML, /1\. Your Name/);

        // 5. pollDownload via [data-dl-kcpp] (running -> in-place banner update -> done -> refreshStatus)
        await root.querySelector('[data-dl-kcpp]').click();
        assert.equal(startDownloadCalls.length, 1);
        assert.equal(startDownloadCalls[0].target, 'koboldcpp');
        assert.equal(intervals.size, 1, 'startDownload must start pollDownload interval');

        dlState = { state: 'running', label: 'KoboldCpp', received: 5242880, total: 10485760, pct: 50 };
        await tickIntervals();
        assert.match(root.querySelector('[data-download-banner]').innerHTML, /50%/);

        dlState = { state: 'done', label: 'KoboldCpp', filename: 'koboldcpp.exe' };
        await tickIntervals();
        assert.equal(intervals.size, 0, 'pollDownload must stop interval when download completes');
        assert.match(root.innerHTML, /Downloaded koboldcpp\.exe into your models folder/);

        // 6. start-engine (alreadyRunning + starting -> pollEngineLaunch)
        currentStatus.current.connected = false;
        currentStatus.localFiles = { kcppBinaryFound: true, ggufCount: 2, ggufNames: ['a.gguf', 'b.gguf'] };
        await wiz.refreshStatus({ silent: true });
        assert.ok(root.querySelector('[data-act="start-engine"]'), 'Start Story AI button should render when local files exist and disconnected');

        startEngineMode = 'already';
        await root.querySelector('[data-act="start-engine"]').click();
        assert.equal(startEngineCalls, 1);
        assert.match(root.innerHTML, /Story AI is already running and connected!/);

        // Now test start-engine launching + pollEngineLaunch ticks
        currentStatus.current.connected = false;
        await wiz.refreshStatus({ silent: true });
        startEngineMode = 'starting';
        await root.querySelector('[data-act="start-engine"]').click();
        assert.equal(startEngineCalls, 2);
        assert.equal(intervals.size, 1, 'start-engine must start pollEngineLaunch interval');

        currentStatus.engineLaunch = { state: 'starting', pct: 64, stage: 'Warming KV' };
        await tickIntervals();
        assert.match(root.querySelector('[data-engine-banner]').innerHTML, /64%/);

        currentStatus.current.connected = true;
        currentStatus.engineLaunch = { state: 'ready' };
        await tickIntervals();
        assert.equal(intervals.size, 0, 'pollEngineLaunch must stop once connected');
        assert.match(root.innerHTML, /Story AI is running and ready to play!/);

        // 7. Remote API mode: probe-api, quick-pick, filter, provider & private-host draft reset, suggestedHostPort, 409 dirty reset, save-story (api)
        await root.querySelector('[data-story-mode="api"]').click();
        assert.ok(root.querySelector('#hsApiProvider'));

        // Populate fields & test probe-api success + baseUrl/protocol change handlers
        root.querySelector('#hsApiKey').value = 'sk-or-test-123';
        await root.querySelector('#hsApiKey').emit('input');
        root.querySelector('#hsApiBaseUrl').value = 'https://openrouter.ai/api/v1';
        await root.querySelector('#hsApiBaseUrl').emit('change');
        await root.querySelector('#hsApiProtocol').emit('change');
        await root.querySelector('[data-act="probe-api"]').click();
        assert.equal(probeApiCalls.length, 1);
        assert.equal(probeApiCalls[0].apiKey, 'sk-or-test-123');
        assert.match(root.innerHTML, /2 models loaded/);
        assert.match(root.innerHTML, /anthropic\/claude-sonnet-4\.6/);

        // Quick-pick helper model & filter input
        await root.querySelector('[data-pick-api-helper="openai/gpt-4o-mini"]').click();
        assert.equal(root.querySelector('#hsApiHelperModel').value, 'openai/gpt-4o-mini');
        root.querySelector('#hsApiModelFilter').value = 'gpt-4o';
        await root.querySelector('#hsApiModelFilter').emit('input');
        assert.match(root.innerHTML, /openai\/gpt-4o-mini/);
        assert.equal(root.innerHTML.includes('data-pick-api-story="anthropic/claude-sonnet-4.6"'), false);

        // Provider change resets draft (apiKey, model, helperModel, modelFilter, discoveredModels)
        root.querySelector('#hsApiProvider').value = 'anthropic';
        await root.querySelector('#hsApiProvider').emit('change');
        assert.equal(root.querySelector('#hsApiModel').value, '');
        assert.equal(root.querySelector('#hsApiHelperModel').value, '');
        assert.equal(root.querySelector('#hsApiKey').value, '');
        assert.equal(root.querySelector('#hsApiProtocol').value, 'anthropic');

        // Private host click (with port -> http://, without port -> https://) resets provider to custom & clears draft
        root.querySelector('#hsApiModel').value = 'stale-model';
        await root.querySelector('[data-pick-private-host="192.168.1.50:11434"]').click();
        assert.equal(root.querySelector('#hsApiProvider').value, 'custom');
        assert.equal(root.querySelector('#hsApiBaseUrl').value, 'http://192.168.1.50:11434/v1');
        assert.equal(root.querySelector('#hsApiModel').value, '');

        await root.querySelector('[data-pick-private-host="lan.ts.net"]').click();
        assert.equal(root.querySelector('#hsApiBaseUrl').value, 'https://lan.ts.net/v1');

        // probe-api suggestedHostPort error renders privateHosts snippet
        nextProbeApiBehavior = 'suggested';
        await root.querySelector('[data-act="probe-api"]').click();
        assert.match(root.innerHTML, /"privateHosts": \["10\.0\.0\.9:11434"\]/);
        nextProbeApiBehavior = 'ok';

        // save-story in API mode: suggestedHostPort error
        root.querySelector('#hsApiModel').value = 'llama-3.3-70b';
        root.querySelector('#hsApiMaxCtx').value = '65536';
        root.querySelector('#hsApiRemoteTries').value = 'block';
        nextApplyApiBehavior = 'suggested';
        await root.querySelector('[data-act="save-story"]').click();
        assert.match(root.innerHTML, /"privateHosts": \["10\.0\.0\.5:11434"\]/);
        assert.match(root.innerHTML, /Private host blocked/);

        // save-story in API mode: 409 conflict resets dirty story/api/playerName back to server status
        root.querySelector('#hsPlayerName').value = 'UnsavedStaleName';
        nextApplyApiBehavior = '409';
        await root.querySelector('[data-act="save-story"]').click();
        assert.match(root.innerHTML, /Concurrent setup edit/);
        assert.equal(root.querySelector('#hsPlayerName').value, 'Rowan', '409 must reset dirty playerName back to server value');

        // save-story in API mode: success sends disableLocal: true and advances to voices
        await root.querySelector('[data-story-mode="api"]').click();
        root.querySelector('#hsApiModel').value = 'anthropic/claude-sonnet-4.6';
        await root.querySelector('[data-act="save-story"]').click();
        const apiSavePayload = applyApiCalls.at(-1);
        assert.equal(apiSavePayload.enabled, true);
        assert.equal(apiSavePayload.disableLocal, true);
        assert.equal(apiSavePayload.storyRoute, 'api');
        assert.equal(apiSavePayload.helperRoute, 'api');
        assert.match(root.innerHTML, /2\. Read Aloud/);

        // 8. save-story in Hybrid mode (applyLlm + applyApi disableLocal: false + storyRoute/helperRoute)
        wiz.setStep('story');
        await root.querySelector('[data-story-mode="hybrid"]').click();
        root.querySelector('#hsApiStoryRoute').value = 'api';
        root.querySelector('#hsApiHelperRoute').value = 'local';
        root.querySelector('#hsApiModel').value = 'anthropic/claude-sonnet-4.6';
        await root.querySelector('[data-act="save-story"]').click();
        const hybPayload = applyApiCalls.at(-1);
        assert.equal(hybPayload.enabled, true);
        assert.equal(hybPayload.disableLocal, false);
        assert.equal(hybPayload.storyRoute, 'api');
        assert.equal(hybPayload.helperRoute, 'local');
        assert.match(root.innerHTML, /2\. Read Aloud/);

        // Switching back from hybrid -> local calls applyApi({ enabled: false, clearApiKey: false })
        // AND auto-starts installed disconnected KoboldCpp silently
        wiz.setStep('story');
        currentStatus.current.connected = false;
        currentStatus.engineLaunch = { state: 'idle' };
        startEngineMode = 'already';
        await root.querySelector('[data-story-mode="local"]').click();
        await root.querySelector('[data-act="save-story"]').click();
        assert.equal(applyApiCalls.at(-1).enabled, false);
        assert.equal(startEngineCalls, 3, 'local save-story auto-starts installed disconnected KoboldCpp');

        // 9. Voices step: syncInputs, voice pickers, tabs, detected tts pick, preview-voice errors/stop, rescan, skip-voices -> painting
        currentStatus.tts.detected = [{ label: 'Kokoro Local', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', voices: ['af_heart', 'am_adam'], defaultVoice: 'af_heart' }];
        await wiz.refreshStatus({ silent: true });
        await root.querySelector('[data-pick-tts="0"]').click();
        assert.match(root.innerHTML, /Selected Kokoro Local/);
        root.querySelector('#hsTtsVoicePick').value = 'am_adam';
        await root.querySelector('#hsTtsVoicePick').emit('change');
        root.querySelector('#hsTtsVoice').value = 'bf_emma';
        await root.querySelector('#hsTtsVoice').emit('change');
        await root.querySelector('[data-tts-backend="none"]').click();
        await root.querySelector('[data-tts-backend="openai-tts"]').click();
        currentStatus.tts.detected = [];
        await wiz.refreshStatus({ silent: true });
        await root.querySelector('[data-voice-tab="docker-cpu"]').click();
        assert.match(root.innerHTML, /kokoro-fastapi-cpu/);

        root.querySelector('#hsTtsEndpoint').value = 'http://127.0.0.1:8881';
        root.querySelector('#hsTtsModel').value = 'kokoro-v2';
        root.querySelector('#hsTtsVoice').value = 'am_adam';
        await root.querySelector('[data-act="rescan"]').click();
        assert.match(root.innerHTML, /Scan complete/);
        assert.match(root.innerHTML, /127\.0\.0\.1:8881/);
        await root.querySelector('[data-act="skip-voices"]').click();
        assert.match(root.innerHTML, /3\. Scene Painting/);
        assert.match(root.innerHTML, /Skipped/);

        // 10. Painting step: syncInputs, preset/protocol switches, detected painter pick, rescan, back, save-paint (not ready -> ready -> none)
        await root.querySelector('[data-act="back"]').click();
        assert.match(root.innerHTML, /2\. Read Aloud/, 'back on painting must return to voices via data-prev="voices"');
        await root.querySelector('[data-act="skip-voices"]').click();

        currentStatus.painter.detected = [{ label: 'Forge Local', provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860', models: ['flux-dev'] }];
        await wiz.refreshStatus({ silent: true });
        await root.querySelector('[data-pick-paint="0"]').click();
        assert.match(root.innerHTML, /Selected Forge Local/);
        currentStatus.painter.detected = [];

        await root.querySelector('[data-paint-preset="koboldcpp-sd"]').click();
        assert.equal(root.querySelector('#hsPaintEndpoint').value, 'http://127.0.0.1:5012');
        await root.querySelector('[data-paint-preset="forge"]').click();
        assert.equal(root.querySelector('#hsPaintEndpoint').value, 'http://127.0.0.1:7860');
        root.querySelector('#hsPaintProviderSel').value = 'openai-images';
        await root.querySelector('#hsPaintProviderSel').emit('change');
        assert.equal(root.querySelector('#hsPaintEndpoint').value, 'http://127.0.0.1:8080');
        root.querySelector('#hsPaintProviderSel').value = 'sd-webui';
        await root.querySelector('#hsPaintProviderSel').emit('change');
        assert.equal(root.querySelector('#hsPaintEndpoint').value, 'http://127.0.0.1:7860');
        root.querySelector('#hsPaintEndpoint').value = 'http://127.0.0.1:7861';
        root.querySelector('#hsPaintModel').value = 'flux-klein';
        root.querySelector('#hsPaintUnload').checked = false;

        // save-paint when painter not ready stays on painting with calm guidance
        nextApplyPaintReady = false;
        await root.querySelector('[data-act="save-paint"]').click();
        assert.equal(applyAddonCalls.at(-1).kind, 'painter');
        assert.equal(applyAddonCalls.at(-1).endpoint, 'http://127.0.0.1:7861');
        assert.equal(applyAddonCalls.at(-1).remoteModel, 'flux-klein');
        assert.equal(applyAddonCalls.at(-1).unloadLlm, false);
        assert.match(root.innerHTML, /Saved your Scene Painting preference/);

        // rescan on painting step
        await root.querySelector('[data-act="rescan"]').click();
        assert.match(root.innerHTML, /Scan complete/);

        // save-paint with provider: 'none' marks skipped and advances to remote
        await root.querySelector('[data-paint-preset="none"]').click();
        await root.querySelector('[data-act="save-paint"]').click();
        assert.equal(applyAddonCalls.at(-1).provider, 'none');
        assert.match(root.innerHTML, /4\. Phone &amp; Tablet Access/);

        // Back to painting -> forge ready -> save-paint clears skipped and advances to remote
        await root.querySelector('[data-act="back"]').click();
        await root.querySelector('[data-paint-preset="forge"]').click();
        nextApplyPaintReady = true;
        await root.querySelector('[data-act="save-paint"]').click();
        assert.match(root.innerHTML, /4\. Phone &amp; Tablet Access/);

        // 11. Remote step: rescan, skip-remote -> back -> finish-remote -> done rescan
        await root.querySelector('[data-act="rescan"]').click();
        assert.match(root.innerHTML, /local browser mode only/i);

        await root.querySelector('[data-act="skip-remote"]').click();
        assert.match(root.innerHTML, /5\. You/);
        assert.match(root.innerHTML, /data-step-nav="remote"[\s\S]*?Skipped/);

        wiz.setStep('remote');
        await root.querySelector('[data-act="back"]').click();
        assert.match(root.innerHTML, /3\. Scene Painting/, 'back on remote must return to painting via data-prev="painting"');

        wiz.setStep('remote');
        await root.querySelector('[data-act="finish-remote"]').click();
        assert.match(root.innerHTML, /5\. You/);
        const remoteNavMatch = root.innerHTML.match(/<button[^>]*data-step-nav="remote"[^>]*>[\s\S]*?<\/button>/);
        assert.ok(remoteNavMatch, 'remote step nav button should render');
        assert.equal(remoteNavMatch[0].includes('Skipped'), false, 'finish-remote clears skipped badge on remote');

        // rescan on done step + story step (authRequired + other detected)
        await root.querySelector('[data-act="rescan"]').click();
        assert.match(root.innerHTML, /Story AI:/);

        wiz.setStep('story');
        currentStatus.current.connected = false;
        currentStatus.detected = [
            { backend: 'koboldcpp', host: '127.0.0.1', port: 5012, label: 'KoboldCpp', ok: false, isCurrent: true, authRequired: true },
        ];
        await root.querySelector('[data-act="rescan"]').click();
        assert.match(root.innerHTML, /needs its password/i);

        // Switching preset to Ollama updates painter unloadLlm via reconcilePainterWithStoryBackend
        await root.querySelector('[data-preset-llm="ollama"]').click();
        assert.equal(root.querySelector('#hsPort').value, '11434');

        // Selecting detected LLM populates storyDraft
        currentStatus.detected = [
            { backend: 'openai-compat', host: '127.0.0.1', port: 11434, label: 'Ollama', ok: true, isCurrent: false, activeModel: 'gemma3:27b' },
        ];
        await wiz.refreshStatus({ silent: true });
        await root.querySelector('[data-pick-llm="0"]').click();
        assert.match(root.innerHTML, /Selected Ollama \(gemma3:27b\)/);

        wiz.destroy();
    });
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
    await new Promise(r => setTimeout(r, 15));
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
                { id: 'smiling', matchPattern: '\\b(?:smil|grin)\\w*', altRefKey: 'ref_smiling' },
            ],
        },
    });
    assert.equal(richPack.painter.othersPattern, longOthers, 'normalizeWorldRules must preserve long othersPattern up to 2400 chars');
    assert.equal(richPack.painter.detailTriggers?.length, 1, 'detailTriggers with plural ? suffixes must not be stripped');
    assert.equal(richPack.painter.poseStates?.[0]?.stripPattern, boundedStrip, 'bounded poseState stripPattern must be preserved');
    assert.equal(richPack.painter.poseStates?.[1]?.matchPattern, '\\b(?:smil|grin)\\w*', 'per-character poseState matchPattern without trigger must be preserved');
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

test('per-card expression portraits & portrait upload/remove lifecycle: independent mood routing, World Rules precedence, and base-ref pose painting', async () => {
    const {
        STANDARD_EXPRESSION_PRESETS,
        resolveExpressionSlots,
        resolveScenePortraitRefs,
        REF_TAG_RE,
    } = await import('../shared/lib/pictures.js');
    const { compileSafeUserRegex } = await import('../shared/lib/text.js');

    // 0. Every built-in expression preset regex must pass the ReDoS safety guard
    for (const preset of STANDARD_EXPRESSION_PRESETS) {
        assert.ok(compileSafeUserRegex(preset.matchPattern, 'i', 800), `${preset.key} matchPattern must compile safely`);
    }

    // 1. WebP ref tags match REF_TAG_RE
    const webpMatches = [...'Mira stands here. [ref: Mira = user/images/N/depart-upload-1.webp]'.matchAll(REF_TAG_RE)];
    assert.equal(webpMatches.length, 1);
    assert.equal(webpMatches[0][1], 'user/images/N/depart-upload-1.webp');

    // 2. resolveExpressionSlots merges custom World Rules poseStates ahead of built-in presets without duplicates
    const slots = resolveExpressionSlots([
        { id: 'battle-ready', altRefKey: 'ref_battle', matchPattern: '\\bsword\\b' },
        { id: 'smiling', altRefKey: 'ref_smiling', matchPattern: '\\bsmirk\\w*\\b' },
    ]);
    assert.equal(slots[0].key, 'ref_battle');
    assert.equal(slots[0].custom, true);
    assert.equal(slots[1].key, 'ref_smiling');
    assert.equal(slots[1].matchPattern, '\\bsmirk\\w*\\b', 'World Rules regex overrides built-in preset for same altRefKey');
    assert.equal(slots.filter(s => s.key === 'ref_smiling').length, 1, 'must not duplicate overridden preset');
    assert.ok(slots.some(s => s.key === 'ref_terrified' && s.custom === false));

    // 3. resolveScenePortraitRefs picks each character's own mood portrait independently (zero cross-bleed)
    const people = [
        {
            name: 'Mira Vance',
            url: 'user/images/N/mira-neutral.jpg',
            posePortraits: {
                ref_smiling: { url: 'user/images/N/mira-smile.jpg' },
                ref_terrified: { url: 'user/images/N/mira-terrified.jpg' },
            },
        },
        {
            name: 'Bram',
            url: 'user/images/N/bram-neutral.jpg',
            posePortraits: {
                ref_smiling: { url: 'user/images/N/bram-smile.jpg' },
                ref_scared: { url: 'user/images/N/bram-worried.jpg' },
            },
        },
    ];
    const resolved = resolveScenePortraitRefs(
        'Mira stands quietly by the doorway with a steady gaze. Bram laughs and beams across the table.',
        people,
        [],
    );
    assert.equal(resolved[0].url, 'user/images/N/mira-neutral.jpg', 'quiet Mira stays on neutral base portrait');
    assert.equal(resolved[1].url, 'user/images/N/bram-smile.jpg', 'beaming Bram switches to ref_smiling');

    const resolved2 = resolveScenePortraitRefs(
        'Mira cowers in tears beside the pillar while Bram looks anxious and worried.',
        people,
        [],
    );
    assert.equal(resolved2[0].url, 'user/images/N/mira-terrified.jpg');
    assert.equal(resolved2[1].url, 'user/images/N/bram-worried.jpg');

    // 4. End-to-end painter controller: uploadCardPortrait, paintMissingExpressions + keepStagedPoses (with base portrait ref), paintPassage mood switch, and removeCardPortrait
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Workshop',
        character: { name: 'Narrator' },
        book: 'Chat Book Workshop',
        bookData: {
            entries: {
                0: {
                    uid: 0,
                    comment: 'Mira',
                    key: ['Mira'],
                    depart_type: 'character',
                    depart_looks: 'brass goggles and oil-stained coat',
                    content: 'Mira is the clockwork mechanic.',
                },
            },
        },
        lines: [
            { chat_metadata: { depart: { playerName: 'Alex' } } },
            { is_user: false, mes: 'Mira smiles warmly as she tunes the lantern.' },
        ],
    });
    const uploaded = [];
    const deleted = [];
    const paintCalls = [];
    const fakePng = {
        size: 16,
        type: 'image/png',
        arrayBuffer: async () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]).buffer,
    };
    const stagedPoseUrl = 'api/relay/paint/staged/00000000000000000000000000000001.jpg';
    const painter = createPainterController({
        store,
        api: {
            uploadImage: async (body) => {
                uploaded.push(body);
                return { ok: true, url: `user/images/Narrator/depart-upload-${uploaded.length}.png` };
            },
            deleteImage: async (body) => { deleted.push(body.path); return { ok: true }; },
            paintPing: async () => ({ available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 4, loraChars: [] }),
            paintStart: async (body) => { paintCalls.push(body); return { job: `j-expr-${paintCalls.length}` }; },
            paintStatus: async () => {
                const req = paintCalls.at(-1);
                const itemId = req?.items?.[0]?.id || 'r1';
                const url = req?.ephemeral ? stagedPoseUrl : `user/images/Narrator/depart-pose-${paintCalls.length}.jpg`;
                return { phase: 'done', endedAt: Date.now(), results: [{ id: itemId, url, seed: 7 }] };
            },
            paintCommitStaged: async ({ keepUrls }) => ({
                ok: true,
                committed: Object.fromEntries(keepUrls.map(u => [u, 'user/images/Narrator/depart-pose-1.jpg'])),
            }),
            paintDiscardStaged: async () => ({ ok: true }),
            paintCancel: async () => ({}),
        },
        toast: () => {},
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async () => 'Inside the workshop, Mira smiles warmly while adjusting a brass lantern.',
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });

    // Upload base portrait
    await painter.uploadCardPortrait(0, fakePng, () => {});
    assert.equal(store.state.session.bookData.entries[0].depart_portrait?.url, 'user/images/Narrator/depart-upload-1.png');

    // Paint Smiling expression directly from base portrait via paintMissingExpressions + keepStagedPoses
    const smileSlot = painter.getExpressionSlots().find(s => s.key === 'ref_smiling');
    await painter.paintMissingExpressions(0, [smileSlot], () => {});
    assert.equal(paintCalls.length, 1);
    assert.equal(paintCalls[0].ephemeral, true);
    assert.equal(paintCalls[0].items[0].refs, true, 'paintMissingExpressions must enable refs');
    assert.equal(paintCalls[0].items[0].edit_mode, 'pose');
    assert.ok(paintCalls[0].items[0].prompt.includes('[ref: Mira = user/images/Narrator/depart-upload-1.png]'));
    await painter.keepStagedPoses(0, ['ref_smiling'], () => {});
    assert.equal(
        store.state.session.bookData.entries[0].depart_pose_portraits?.ref_smiling?.url,
        'user/images/Narrator/depart-pose-1.jpg',
    );

    // Painting a smiling scene must automatically attach Mira's smiling expression portrait instead of her base portrait
    await painter.paintPassage(0);
    assert.equal(paintCalls.length, 2);
    assert.ok(
        paintCalls[1].items[0].prompt.includes('[ref: Mira = user/images/Narrator/depart-pose-1.jpg]'),
        'paintPassage must swap in card expression portrait when mood matches',
    );

    // Removing the expression portrait cleans up depart_pose_portraits and requests safe image delete
    await painter.removeCardPortrait(0, () => {}, { poseKey: 'ref_smiling' });
    assert.equal(store.state.session.bookData.entries[0].depart_pose_portraits, undefined);
    assert.ok(deleted.includes('user/images/Narrator/depart-pose-1.jpg'));

    // Upload & remove player portrait
    await painter.uploadPlayerPortrait(fakePng, () => {});
    assert.equal(store.getMeta().portraits?.player?.url, 'user/images/Narrator/depart-upload-2.png');
    await painter.removePlayerPortrait(() => {});
    assert.equal(store.getMeta().portraits, undefined);
    assert.ok(deleted.includes('user/images/Narrator/depart-upload-2.png'));

    // 5. buildKindMembers does NOT misclassify a character as another species just because their bio mentions pets,
    //    and explicit See mode fetches earlier story context for subjects mentioned in seeText without leaking passage cast.
    const store2 = createStore({ storage: null });
    store2.state.rawSettings = {
        userName: 'Alex',
        pictureCards: [
            { id: 'puffling', name: 'Puffling', keys: ['puffling', 'pufflings'], looks: 'tiny fluffy creature with puff tail', note: 'the puffling has a fluffy cottontail' },
        ],
    };
    store2.beginSession({
        avatar: 'Narrator.png',
        file: 'Estate',
        character: { name: 'Narrator' },
        book: 'Chat Book Estate',
        bookData: {
            entries: {
                0: { uid: 0, comment: 'Pipkin', key: ['Pipkin'], depart_type: 'character', depart_looks: 'small hearth-sprite in burlap tunic', content: 'Pipkin is a loyal hearth-sprite. He loves caring for the pufflings in the kitchen.' },
                1: { uid: 1, comment: 'Bram', key: ['Bram'], depart_type: 'character', depart_looks: 'flour-dusted young apprentice grinning widely', content: 'Bram is a cheerful kitchen apprentice.' },
            },
        },
        lines: [
            { chat_metadata: { depart: { playerName: 'Alex', storySummary: 'Earlier, a nervous boy named Maren watched from outside the stone cottage.' } } },
            { is_user: false, mes: 'Maren stood shivering outside the wooden hut in the cold grey rain, amber eyes wide.' },
            { is_user: false, mes: 'Later back inside, Bram waves a floury spoon.' },
            { is_user: false, mes: 'Bram pours hot porridge while chatting happily in the warm kitchen.' },
            { is_user: false, mes: 'Bram tugs your sleeve beside the hearth.' },
            { is_user: false, mes: 'Bram laughs loudly near the stove while Pipkin nods politely.' },
        ],
    });
    const helperReqs = [];
    const paintReqs = [];
    const painter2 = createPainterController({
        store: store2,
        api: {
            paintPing: async () => ({ available: true }),
            paintStart: async (b) => { paintReqs.push(b); return { job: 'j-see-1' }; },
            paintStatus: async () => ({ phase: 'done', endedAt: Date.now(), results: [{ id: 'r1', url: 'user/images/Narrator/depart-see-1.jpg', seed: 9 }] }),
            paintCancel: async () => ({}),
        },
        toast: () => {},
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async (req) => {
            helperReqs.push(req);
            return 'Over-the-shoulder view from inside as Pipkin looks out the rain-streaked window at Maren standing outside the wooden hut.';
        },
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });
    await painter2.paintPassage(4, { seeText: 'Pipkin looks out the window at Maren standing outside his hut' });
    assert.equal(helperReqs.length, 1);
    assert.ok(helperReqs[0].prompt.includes('amber eyes wide'), 'explicit See mode must pull earlier story background for Maren');
    assert.equal(helperReqs[0].prompt.includes('flour-dusted young apprentice'), false, 'explicit See mode must not inject unrelated passage characters into Established visual appearances');
    assert.equal(helperReqs[0].prompt.includes('Puffling:'), false, 'Pipkin bio mentioning pufflings must not misclassify Pipkin as a Puffling');
    assert.equal(paintReqs[0].items[0].prompt.includes('cottontail'), false, 'puffling species note must NOT leak into Pipkin-only scene');
});

test('Cast & Portrait Studio (Phase 3A): staged URLs, api.js staging, sync previewNextShot, zero-drift paintPassage, and chest-up solo portraits', async () => {
    // 1. normalizeImageUrl allows strict 32-hex staged URLs and blocks malformed/traversal/script URLs
    const hex32 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    assert.equal(normalizeImageUrl(`api/relay/paint/staged/${hex32}.jpg`), `/api/relay/paint/staged/${hex32}.jpg`);
    assert.equal(normalizeImageUrl(`/api/relay/paint/staged/${hex32}.webp`), `/api/relay/paint/staged/${hex32}.webp`);
    assert.equal(normalizeImageUrl(`/api/relay/paint/staged/${hex32}.png`), `/api/relay/paint/staged/${hex32}.png`);
    assert.equal(normalizeImageUrl(`/api/relay/paint/staged/${hex32}.svg`), '');
    assert.equal(normalizeImageUrl('/api/relay/paint/staged/short.jpg'), '');
    assert.equal(normalizeImageUrl(`/api/relay/paint/staged/../${hex32}.jpg`), '');
    assert.equal(normalizeImageUrl(`//evil.example/api/relay/paint/staged/${hex32}.jpg`), '');
    assert.equal(normalizeImageUrl('/user/images/../../guide'), '');
    assert.equal(normalizeImageUrl('/user/images/x.svg'), '');
    assert.equal(normalizeImageUrl('/api/relay/memory/../../api/ping'), '');
    assert.equal(normalizeImageUrl('/user/images/N/a.jpg?x=1'), '');
    assert.equal(normalizeImageUrl('/user/images/N/a\\b.jpg'), '');
    assert.equal(normalizeImageUrl('/user/images/Dr. Smith/mira.webp'), '/user/images/Dr. Smith/mira.webp');

    // 2. api.js paintPing(lorasFile), paintCommitStaged, paintDiscardStaged, paintCancel
    const fetchLog = [];
    let tryActive = false;
    const api = createApi({
        isTryActive: () => tryActive,
        fetchImpl: async (url, opts) => {
            fetchLog.push({ url, method: opts.method, headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
            if (String(url).includes('/paint/staged/commit')) {
                return new Response(JSON.stringify({ ok: true, committed: { [`api/relay/paint/staged/${hex32}.jpg`]: 'user/images/N/kept.jpg' } }), { status: 200 });
            }
            if (String(url).includes('/paint/cancel')) {
                return new Response(JSON.stringify({ ok: true, results: [{ id: 'p1', url: `api/relay/paint/staged/${hex32}.jpg` }] }), { status: 200 });
            }
            return new Response(JSON.stringify({ ok: true, available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 4, loraChars: [] }), { status: 200 });
        },
    });
    await api.paintPing('loras.json');
    assert.equal(fetchLog.at(-1).url, '/api/relay/paint/ping?lorasFile=loras.json');
    tryActive = true;
    await api.paintCommitStaged({ keepUrls: [`api/relay/paint/staged/${hex32}.jpg`], discardUrls: [] });
    assert.equal(fetchLog.at(-1).url, '/api/relay/paint/staged/commit');
    assert.equal(fetchLog.at(-1).headers['X-Depart-Try'], '1', 'paintCommitStaged must send X-Depart-Try when Try is active');
    tryActive = false;
    await api.paintDiscardStaged([`api/relay/paint/staged/${hex32}.jpg`]);
    assert.equal(fetchLog.at(-1).url, '/api/relay/paint/staged/discard');
    const cancelRes = await api.paintCancel('job-1');
    assert.equal(cancelRes.results.length, 1, 'paintCancel must return parsed results array');

    // 3. Synchronous previewNextShot + zero-drift paintPassage + chest-up solo portrait omitting depart_scale
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Brasswick',
        character: { name: 'Narrator' },
        book: 'Chat Book Brasswick',
        bookData: {
            entries: {
                0: {
                    uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character',
                    depart_looks: 'brass goggles and patched leather apron',
                    depart_scale: 'tiny',
                    depart_scale_note: "comes up to Rook's knee",
                    depart_mood_words: { ref_smiling: 'chuffed, beamed' },
                    depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                    depart_pose_portraits: {
                        ref_smiling: { url: 'user/images/Narrator/mira-smile.jpg' },
                        ref_angry: { url: 'user/images/Narrator/mira-angry.jpg' },
                    },
                },
                1: {
                    uid: 1, comment: 'Rook', key: ['Rook'], depart_type: 'character',
                    depart_looks: 'tall lantern-keeper in grey wool cloak',
                    depart_scale: 'tall',
                    depart_portrait: { url: 'user/images/Narrator/rook.jpg' },
                },
            },
        },
        lines: [
            {
                chat_metadata: {
                    depart: {
                        playerName: 'Clara',
                        worldRules: { enabled: true, name: 'Clockwork', painter: { lorasFile: 'loras.json' } },
                    },
                },
            },
            { is_user: false, mes: 'Mira looks chuffed beside the workbench while Rook studies the ledger.' },
        ],
    });
    let pingCount = 0;
    const paintCalls = [];
    const helperCalls = [];
    const painter = createPainterController({
        store,
        api: {
            listImageModels: async () => ({ standard: [{ id: 'klein', kind: 'flux2-klein-4b', supportsRefs: true, maxRefs: 4 }], nsfw: [] }),
            paintPing: async (lorasFile) => {
                pingCount++;
                return { available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 4, loraChars: lorasFile ? [{ name: 'Pipkin', trigger: 'pipk', hasRef: false }] : [] };
            },
            paintStart: async (b) => { paintCalls.push(b); return { job: `j-${paintCalls.length}` }; },
            paintStatus: async () => ({ phase: 'done', endedAt: Date.now(), results: [{ id: 'r1', url: `user/images/Narrator/out-${paintCalls.length}.jpg`, seed: 12 }] }),
            paintCancel: async () => ({ ok: true, results: [] }),
            deleteImage: async () => ({ ok: true }),
        },
        toast: () => {},
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async (req) => {
            helperCalls.push(req);
            // LLM paraphrases Mira's mood without smiling words; locked pose_overrides + shot.refTags must preserve Smiling!
            return 'Warm workshop lighting illuminates Mira beside the wooden workbench.';
        },
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });

    await painter.refreshImageModels();
    assert.equal(pingCount, 1);

    // Synchronous previewNextShot: 0 network calls, uses passageText mood fallback + per-card mood words + Leave out
    const preview = painter.previewNextShot({
        seeText: 'Mira and Rook stand by the bench',
        overrides: { excluded: new Set(['card::1']), moods: {} },
    });
    assert.equal(pingCount, 1, 'previewNextShot must be strictly synchronous with 0 network calls');
    assert.equal(preview.available, true);
    const miraMember = preview.cast.find(m => m.name === 'Mira');
    const rookMember = preview.cast.find(m => m.name === 'Rook');
    assert.equal(miraMember.effectivePoseKey, 'ref_smiling', 'passageText mood fallback + depart_mood_words must detect Smiling');
    assert.equal(miraMember.avatarUrl, '/user/images/Narrator/mira-smile.jpg');
    assert.equal(rookMember.excluded, true);

    // Zero-drift paintPassage sends identical ref tag, exclude_names, and pose_overrides
    await painter.paintPassage(0, {
        seeText: 'Mira and Rook stand by the bench',
        seeOverrides: { excluded: new Set(['card::1']), moods: {} },
    });
    assert.equal(helperCalls.length, 1);
    assert.ok(helperCalls[0].prompt.includes('Omit from frame: Rook'));
    assert.ok(helperCalls[0].prompt.includes("tiny pet-sized stature; comes up to Rook's knee"), 'scene prompt must include character scale + note');
    const sceneItem = paintCalls[0].items[0];
    assert.ok(sceneItem.prompt.includes('[ref: Mira = user/images/Narrator/mira-smile.jpg]'), 'must emit previewed smiling ref directly');
    assert.deepEqual(sceneItem.exclude_names, ['Rook']);
    assert.deepEqual(sceneItem.pose_overrides, { mira: 'ref_smiling' });

    // Solo paintPortrait defaults to chest-up framing and omits depart_scale / depart_scale_note
    await painter.paintPortrait(0, () => {});
    const soloPrompt = paintCalls[1].items[0].prompt;
    assert.ok(soloPrompt.includes('clear chest-up character portrait of Mira'), 'solo portrait must default to chest-up framing');
    assert.equal(soloPrompt.includes('tiny pet-sized'), false, 'solo portrait must omit depart_scale');
    assert.equal(soloPrompt.includes("Rook's knee"), false, 'solo portrait must omit depart_scale_note');
});

test('Cast & Portrait Studio (Phase 3A): member-4 batch chunking, single activeJob, cancel partial keep, partial failure, and Portrait Studio A/B/C modal lifecycle', async () => {
    const { createUiDialogs } = await import('../web/js/modals.js');
    const { openPortraitStudio } = await import('../web/js/portrait-studio.js');
    const { createTools } = await import('../web/js/tools.js');

    const store = createStore({ storage: null });
    store.state.account = { isAdmin: false, role: 'member', handle: 'm1' };
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Lanterns',
        character: { name: 'Narrator' },
        book: 'Chat Book Lanterns',
        bookData: {
            entries: {
                0: {
                    uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character',
                    depart_looks: 'copper curls and brass goggles',
                    depart_expression_cues: 'goggles push up when surprised',
                    depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                },
                1: {
                    uid: 1, comment: 'Pipkin', key: ['Pipkin'], depart_type: 'character',
                    depart_looks: 'small hearth-sprite in linen tunic',
                    depart_portrait: { url: 'user/images/Narrator/pipkin.jpg' },
                },
            },
        },
        lines: [{ chat_metadata: { depart: { playerName: 'Clara' } } }, { is_user: false, mes: 'Mira tinkers.' }],
    });

    const hex = (n) => String(n).padStart(32, '0');
    const paintStarts = [];
    const discarded = [];
    const committedCalls = [];
    const toasts = [];
    const paintingTimeline = [];
    store.subscribe((_, topic) => {
        if (topic === 'painting') paintingTimeline.push(store.state.painting ? store.state.painting.text : null);
    });

    let mode = 'all-ok';
    let cancelTrigger = null;
    const painter = createPainterController({
        store,
        api: {
            listImageModels: async () => ({ standard: [{ id: 'qwen', kind: 'qwen-image-2.1-turbo', supportsRefs: true, maxRefs: 6 }], nsfw: [] }),
            paintPing: async () => ({ available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6, loraChars: [] }),
            paintStart: async (body) => {
                paintStarts.push(body);
                return { job: `chunk-${paintStarts.length}` };
            },
            paintStatus: async ({ job }) => {
                const idx = Number(job.split('-')[1]) - 1;
                const req = paintStarts[idx];
                if (mode === 'cancel-mid' && cancelTrigger) {
                    const fn = cancelTrigger;
                    cancelTrigger = null;
                    setTimeout(fn, 0);
                    return { phase: 'painting', done: 2, total: req.items.length, etaSeconds: 5, results: [], failed: [] };
                }
                if (mode === 'partial-fail') {
                    return {
                        phase: 'done', endedAt: Date.now(), done: 2, total: req.items.length,
                        results: req.items.slice(0, 2).map((it, i) => ({ id: it.id, url: `api/relay/paint/staged/${hex(200 + i)}.jpg`, seed: i + 1 })),
                        failed: [{ id: req.items[2].id, message: 'Out of memory' }],
                    };
                }
                return {
                    phase: 'done', endedAt: Date.now(), done: req.items.length, total: req.items.length,
                    results: req.items.map((it, i) => ({ id: it.id, url: `api/relay/paint/staged/${hex(idx * 10 + i + 1)}.jpg`, seed: i + 10 })),
                    failed: [],
                };
            },
            paintCancel: async (job) => {
                const idx = Number(job.split('-')[1]) - 1;
                const req = paintStarts[idx];
                return {
                    ok: true,
                    results: req.items.slice(0, 2).map((it, i) => ({ id: it.id, url: `api/relay/paint/staged/${hex(100 + i)}.jpg`, seed: i + 1 })),
                };
            },
            paintCommitStaged: async ({ keepUrls, discardUrls }) => {
                committedCalls.push({ keepUrls, discardUrls });
                const committed = {};
                keepUrls.forEach((u, i) => { committed[u] = `user/images/Narrator/committed-${committedCalls.length}-${i}.jpg`; });
                return { ok: true, committed };
            },
            paintDiscardStaged: async (urls) => { discarded.push(...urls); return { ok: true }; },
            deleteImage: async () => ({ ok: true }),
        },
        toast: (m, k) => toasts.push({ m, k }),
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async () => 'ok',
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 5,
    });

    // 1. Member account (max 4) painting all 5 slots chunks into 4 + 1 under ONE activeJob (zero null flicker between chunks)
    const slots = painter.getExpressionSlots();
    assert.equal(slots.length, 5);
    await painter.paintMissingExpressions(0, slots, () => {});
    assert.equal(paintStarts.length, 2, 'member 5-slot batch must chunk into 2 server batches');
    assert.equal(paintStarts[0].items.length, 4);
    assert.equal(paintStarts[1].items.length, 1);
    assert.equal(paintStarts[0].ephemeral, true);
    assert.equal(paintStarts[0].items[0].edit_mode, 'pose');
    assert.ok(paintStarts[0].items[0].prompt.includes('goggles push up when surprised'), 'expression cues must be injected');
    assert.equal(paintingTimeline.filter(x => x === null).length, 1, 'store.state.painting must clear ONLY once at batch end (zero mid-chunk flicker)');
    assert.ok(paintingTimeline.some(x => x && /\(1 of 5\)/.test(x)), 'banner must count (1 of 5)');
    assert.equal(Object.keys(painter.getStagedPoses('', 0)).length, 5);

    // Keeping one staged pose commits via paintCommitStaged and saves depart_pose_portraits
    await painter.keepStagedPoses(0, ['ref_smiling'], () => {});
    assert.equal(committedCalls.length, 1);
    assert.equal(store.state.session.bookData.entries[0].depart_pose_portraits?.ref_smiling?.url, 'user/images/Narrator/committed-1-0.jpg');
    assert.equal(Object.keys(painter.getStagedPoses('', 0)).length, 4);

    // tools.js clearCardEdit() discards remaining unkept staged poses on Back/Done/tab switch
    const tools = createTools({
        sheetEl: { hidden: true, querySelector: () => null },
        tabsEl: { querySelectorAll: () => [] },
        bodyEl: { innerHTML: '', querySelector: () => ({ addEventListener() {}, value: '', checked: false }), querySelectorAll: () => [] },
        store, api: {}, toast: () => {}, openModal: () => {}, voices: null, painter, continuity: null,
        onSaveMeta: async () => ({}), onSaveBook: async () => ({}), onSaveSettings: async () => {},
        onRefreshModels: async () => {}, onSwitchModel: async () => {},
    });
    tools.openCard(0);
    tools.close();
    assert.equal(Object.keys(painter.getStagedPoses('', 0)).length, 0, 'clearCardEdit via tools.close must clear stagedPoses');
    assert.equal(discarded.length, 4, 'clearCardEdit must discard all 4 remaining staged URLs');

    // 2. Mid-batch Cancel keeps finished results as .is-new tiles with exact toast
    mode = 'cancel-mid';
    cancelTrigger = () => { void painter.cancelActivePaint(); };
    await painter.paintMissingExpressions(0, slots.slice(0, 4), () => {});
    assert.equal(Object.keys(painter.getStagedPoses('', 0)).length, 2, 'cancelled batch must retain 2 finished tiles as .is-new');
    assert.ok(toasts.some(t => t.m === 'Stopped — 2 new expressions ready to review'));
    painter.discardStagedForCard('', 0);

    // 3. Partial failure marks failed tile and toasts exact message
    mode = 'partial-fail';
    await painter.paintMissingExpressions(0, slots.slice(0, 3), () => {});
    const stPartial = painter.getStagedPoses('', 0);
    assert.equal(stPartial[slots[2].key]?.failed, true);
    assert.equal(stPartial[slots[2].key]?.message, 'Out of memory');
    assert.ok(toasts.some(t => t.m === 'Painted 2 of 3 — tap the red tile to retry'));

    // 4. Portrait Studio modal (A/B/C 3-to-compare, unsaved-close footer swap, Try again discard, Keep B, and clearSession force-close)
    mode = 'all-ok';
    const makeEl = (tag = 'div') => {
        const listeners = new Map();
        const children = [];
        const classes = new Set();
        let _html = '';
        const el = {
            tagName: tag.toUpperCase(),
            hidden: true,
            disabled: false,
            textContent: '',
            get innerHTML() { return _html; },
            set innerHTML(v) { _html = String(v ?? ''); children.length = 0; },
            value: '',
            dataset: {},
            children,
            classList: {
                add: (...cs) => cs.forEach(c => classes.add(c)),
                remove: (...cs) => cs.forEach(c => classes.delete(c)),
                contains: c => classes.has(c),
            },
            addEventListener: (ev, fn) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(fn);
            },
            dispatch: (ev, e = {}) => {
                for (const fn of listeners.get(ev) || []) fn(e);
            },
            appendChild: (c) => { children.push(c); return c; },
            prepend: (c) => { children.unshift(c); return c; },
            contains: () => false,
            querySelector: (sel) => el._qs?.(sel) || null,
            querySelectorAll: (sel) => el._qsa?.(sel) || [],
            focus() {},
        };
        return el;
    };
    const modalBackdropEl = makeEl();
    const modalTitleEl = makeEl();
    const modalBodyEl = makeEl();
    const modalFooterEl = makeEl();
    const closeBtn = makeEl('button');
    let reqInputVal = 'add round brass spectacles';
    modalBodyEl._qs = (sel) => {
        if (sel === '#psRequest') return { value: reqInputVal };
        if (sel === '#psFraming') return { value: 'head-shoulders' };
        return null;
    };
    const origDoc = globalThis.document;
    globalThis.document = {
        body: makeEl('body'),
        documentElement: { style: { setProperty() {}, removeProperty() {} } },
        createElement: (tag) => makeEl(tag),
        activeElement: null,
        contains: () => false,
    };
    try {
        const dialogs = createUiDialogs({
            toastStackEl: makeEl(),
            modalBackdropEl,
            modalTitleEl,
            modalBodyEl,
            modalFooterEl,
            closeBtn,
            dialogEl: modalBackdropEl,
        });
        let updatedCount = 0;
        openPortraitStudio({
            openModal: dialogs.openModal,
            painter,
            store,
            toast: (m, k) => toasts.push({ m, k }),
            card: store.state.session.bookData.entries[0],
            cardUid: 0,
            bookName: '',
            mode: 'tweak',
            onUpdated: () => { updatedCount++; },
        });
        assert.equal(modalTitleEl.textContent, 'Tweak portrait — Mira');
        assert.ok(modalBodyEl.innerHTML.includes('What should change?'));
        assert.ok(modalBodyEl.innerHTML.includes('/guide#portrait-tweak'));
        assert.ok(modalBodyEl.innerHTML.includes('Framing'));
        assert.equal(modalBodyEl.innerHTML.includes('Change strength'), false, 'placebo Change strength must be omitted');

        // Switch to 3 to compare + input request -> click Paint tweak
        modalBodyEl.dispatch('input', { target: { id: 'psRequest' } });
        modalBodyEl.dispatch('click', { target: { closest: (s) => (s === '[data-ps-count]' ? { dataset: { psCount: '3' } } : null) } });
        const paintBtn = modalFooterEl.children.find(b => b.textContent === 'Paint tweak');
        assert.ok(paintBtn && !paintBtn.disabled);
        const startCountBefore = paintStarts.length;
        paintBtn.dispatch('click');
        await new Promise(r => setTimeout(r, 30));
        assert.equal(paintStarts.length, startCountBefore + 1);
        assert.equal(paintStarts.at(-1).items.length, 3);
        assert.equal(paintStarts.at(-1).items[0].edit_mode, 'tweak');
        assert.ok(paintStarts.at(-1).items[0].prompt.startsWith('add round brass spectacles'), 'tweak prompt must lead directly with user request (no style boilerplate wall)');
        assert.ok(paintStarts.at(-1).items[0].prompt.includes('head-and-shoulders'));
        assert.ok(modalBodyEl.innerHTML.includes('Edit request'));
        assert.ok(modalBodyEl.innerHTML.includes('·</span> <button'), 'middle dot must stay inside muted quote span so wrapped Edit request never starts with a dot');

        // Unsaved-close guard: closeModal returns false and swaps footer to "Discard 3 unsaved versions?"
        assert.equal(dialogs.closeModal(), false, 'closing with 3 unkept candidates must trigger inline footer guard');
        const qSpan = modalFooterEl.children.find(c => c.textContent === 'Discard 3 unsaved versions?');
        assert.ok(qSpan && /\bdep-modal-confirm-q\b/.test(qSpan.className || ''));
        const keepLookingBtn = modalFooterEl.children.find(b => b.textContent === 'Keep looking');
        assert.ok(keepLookingBtn);
        keepLookingBtn.dispatch('click');

        // Try again discards prior 3 candidates BEFORE starting retry batch
        const discardedBeforeRetry = discarded.length;
        const tryAgainBtn = modalFooterEl.children.find(b => b.textContent === 'Try again');
        tryAgainBtn.dispatch('click');
        assert.equal(discarded.length, discardedBeforeRetry + 3, 'Try again must discard prior 3 candidates before retrying');
        await new Promise(r => setTimeout(r, 30));

        // Pick B (index 1) and click Keep B
        modalBodyEl.dispatch('click', { target: { closest: (s) => (s === '[data-ps-pick]' ? { dataset: { psPick: '1' } } : null) } });
        const keepB = modalFooterEl.children.find(b => b.textContent === 'Keep B');
        assert.ok(keepB, 'selecting index 1 must label primary button Keep B');
        keepB.dispatch('click');
        await new Promise(r => setTimeout(r, 10));
        assert.equal(committedCalls.at(-1).keepUrls.length, 1);
        assert.equal(committedCalls.at(-1).discardUrls.length, 2, 'Keep B must discard siblings A & C');
        assert.equal(updatedCount, 1);
        assert.equal(modalBackdropEl.hidden, true);
        assert.ok(toasts.some(t => t.m === 'Portrait updated' && t.k === 'ok'));

        // Derive mode: Match another character -> enabled immediately without request, sends edit_mode: 'derive'
        // Also verify switching Start from in Tweak mode updates modal title dynamically and derive puts request ahead of depart_looks without leaking backstory species
        store.state.rawSettings = {
            pictureCards: [
                { id: 'pc-sprite', name: 'Hearth-sprite', keys: ['hearth-sprite', 'hearth sprite'], looks: 'tiny barefoot sprite with large tapered ears and ruffled tunic', note: 'hearth-sprite species note' },
                { id: 'pc-puffling', name: 'Puffling', keys: ['puffling', 'pufflings'], looks: 'kitten-sized fluffy creature with pug muzzle and cottontail puff', note: 'puffling species note' },
            ],
        };
        store.state.session.bookData.entries[2] = {
            uid: 2,
            comment: 'Bram',
            key: ['Bram'],
            depart_type: 'character',
            depart_looks: 'A hearth-sprite toddler with wide amber eyes.',
            content: 'Bram is the eldest child of Rook and Clara, a hearth-sprite toddler living in the loft. Initially curious, Bram befriended Pipkin and played with the pufflings.',
        };
        store.state.session.bookData.entries[3] = {
            uid: 3,
            comment: 'Clara',
            key: ['Clara'],
            depart_type: 'character',
            depart_looks: 'A gaunt female sprite with silver braids.',
            content: 'Clara is a scarred hearth-sprite who arrived at the estate with her children.',
        };

        // Solo paintPortrait on Bram matches Hearth-sprite ONLY (zero Puffling bleed from sentence 2)
        await painter.paintPortrait(2, () => {});
        const bramSolo = paintStarts.at(-1).items[0].prompt;
        assert.ok(bramSolo.includes('Hearth-sprite:'), 'solo portrait must still attach character own species Picture Card');
        assert.equal(bramSolo.includes('Puffling'), false, 'solo portrait must NOT leak species mentioned later in biography');
        assert.equal(bramSolo.includes('pug muzzle'), false);
        assert.equal(bramSolo.includes('puffling species note'), false);

        // Solo paintPortrait on Clara (depart_looks omits "hearth-sprite", sentence 1 has it before "who arrived...") still matches Hearth-sprite cleanly
        await painter.paintPortrait(3, () => {});
        assert.ok(paintStarts.at(-1).items[0].prompt.includes('Hearth-sprite:'), 'card with species in sentence 1 must match Hearth-sprite');

        // Derive on Bram from Pipkin with request: omits generic species wall/hints & backstory species, places user request ahead of depart_looks
        const deriveOut = await painter.paintPortraitVariants({
            cardUid: 2,
            source: { owner: 'Pipkin', url: 'user/images/Narrator/pipkin.jpg' },
            mode: 'derive',
            request: 'younger, brown eyes, more rugged',
            count: 1,
            framing: 'chest-up',
        });
        assert.equal(deriveOut.results.length, 1);
        const bramDerivePrompt = paintStarts.at(-1).items[0].prompt;
        assert.equal(bramDerivePrompt.includes('Puffling'), false, 'derive prompt must NOT leak backstory species');
        assert.equal(bramDerivePrompt.includes('barefoot'), false, 'derive prompt must omit generic species Picture Card boilerplate that breaks chest-up framing');
        assert.equal(bramDerivePrompt.includes('hearth-sprite species note'), false, 'derive prompt must omit redundant generic species hints');
        const reqIdx = bramDerivePrompt.indexOf('younger, brown eyes, more rugged');
        const looksIdx = bramDerivePrompt.indexOf('A hearth-sprite toddler with wide amber eyes');
        assert.ok(reqIdx > 0 && looksIdx > reqIdx, 'derive prompt must place explicit user request BEFORE card depart_looks');
        painter.discardStaged(deriveOut.results.map(r => r.url));

        // Tweak naming another character with a portrait attaches them as secondary [ref:] AFTER primary portrait
        const multiTweak = await painter.paintPortraitVariants({
            cardUid: 0,
            source: { owner: 'Mira', url: 'user/images/Narrator/mira.jpg' },
            mode: 'tweak',
            request: 'make her look much younger like Pipkin',
            count: 1,
            framing: 'chest-up',
        });
        assert.equal(multiTweak.results.length, 1);
        const multiPrompt = paintStarts.at(-1).items[0].prompt;
        const miraRefIdx = multiPrompt.indexOf('[ref: Mira = user/images/Narrator/mira.jpg]');
        const pipRefIdx = multiPrompt.indexOf('[ref: Pipkin = user/images/Narrator/pipkin.jpg]');
        assert.ok(miraRefIdx > 0 && pipRefIdx > miraRefIdx, 'tweak mentioning Pipkin must keep primary [ref: Mira] ahead of secondary [ref: Pipkin]');
        painter.discardStaged(multiTweak.results.map(r => r.url));

        // Tweak modal switching Start from -> another character updates modalTitle dynamically
        reqInputVal = '';
        openPortraitStudio({
            openModal: dialogs.openModal,
            painter,
            store,
            toast: (m, k) => toasts.push({ m, k }),
            card: store.state.session.bookData.entries[0],
            cardUid: 0,
            bookName: '',
            mode: 'tweak',
            onUpdated: () => {},
        });
        assert.equal(modalTitleEl.textContent, 'Tweak portrait — Mira');
        modalBodyEl.dispatch('change', { target: { id: 'psSource', value: 'card::1' } });
        assert.equal(modalTitleEl.textContent, 'Match another character — Mira', 'switching Start from to another character must update modal title');
        dialogs.closeModal({ force: true });

        reqInputVal = '';
        openPortraitStudio({
            openModal: dialogs.openModal,
            painter,
            store,
            toast: (m, k) => toasts.push({ m, k }),
            card: store.state.session.bookData.entries[0],
            cardUid: 0,
            bookName: '',
            mode: 'derive',
            onUpdated: () => {},
        });
        assert.equal(modalTitleEl.textContent, 'Match another character — Mira');
        assert.ok(modalBodyEl.innerHTML.includes('Anything else? (optional)'));
        const deriveBtn = modalFooterEl.children.find(b => b.textContent === 'Paint from Pipkin');
        assert.ok(deriveBtn && !deriveBtn.disabled, 'derive primary button must be enabled immediately');
        deriveBtn.dispatch('click');
        await new Promise(r => setTimeout(r, 30));
        assert.equal(paintStarts.at(-1).items[0].edit_mode, 'derive');
        assert.ok(paintStarts.at(-1).items[0].prompt.includes('[ref: Pipkin = user/images/Narrator/pipkin.jpg]'));

        // clearSession() force-closes open modal and discards all staged candidates
        const discardedBeforeClear = discarded.length;
        painter.clearSession();
        assert.equal(modalBackdropEl.hidden, true, 'clearSession must force-close open Portrait Studio modal');
        assert.ok(discarded.length > discardedBeforeClear, 'clearSession must discard staged candidates');
    } finally {
        globalThis.document = origDoc;
    }
});

test('Cast & Portrait Studio (Phase 3A): tools-cards Size chips, 5-tile contact sheet, saveCardBeforePaint, non-ref/offline copy, and XSS escaping', async () => {
    const { renderCardsTab } = await import('../web/js/tools-cards.js');
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Clockwork',
        character: { name: 'Narrator' },
        book: 'Chat Book Clockwork',
        bookData: {
            entries: {
                0: {
                    uid: 0,
                    comment: 'Mira <img src=x onerror=alert(1)>',
                    key: ['Mira'],
                    depart_type: 'character',
                    depart_looks: 'brass goggles',
                    depart_scale: 'short',
                    depart_scale_note: 'shorter than <script>x</script>',
                    depart_expression_cues: '<b>ears</b> flatten',
                    depart_mood_words: { ref_smiling: 'chuffed' },
                    depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                    depart_pose_portraits: { ref_smiling: { url: 'user/images/Narrator/mira-smile.jpg' } },
                },
            },
        },
        lines: [{ chat_metadata: { depart: { playerName: 'Clara' } } }, { is_user: false, mes: 'Mira arrives.' }],
    });

    const paintCalls = [];
    let savedBooks = 0;
    let refState = { offline: false, refsEnabled: false, offReason: 'model' };
    const { STANDARD_EXPRESSION_PRESETS } = await import('../shared/lib/pictures.js');
    const stubPainter = {
        getCardPortrait: (e) => e.depart_portrait || null,
        getCardPosePortraits: (e) => e.depart_pose_portraits || {},
        getStagedPoses: () => ({}),
        busyPoseKeys: () => [],
        getExpressionSlots: () => STANDARD_EXPRESSION_PRESETS,
        portraitRefState: () => refState,
        paintPortrait: async (uid) => { paintCalls.push(uid); },
    };

    let paintClick = null;
    const makeCardBody = () => ({
        innerHTML: '',
        querySelector(sel) {
            if (sel === '#btnPaintPortrait') return { disabled: false, dataset: { idleLabel: 'Repaint portrait' }, isConnected: true, addEventListener: (ev, fn) => { if (ev === 'click') paintClick = fn; } };
            if (sel === '#cName') return { value: 'Mira', addEventListener() {} };
            if (sel === '#cKind') return { value: 'character', addEventListener() {} };
            if (sel === '#cKeys') return { value: 'Mira', addEventListener() {} };
            if (sel === '#cLooks') return { value: 'updated brass goggles', addEventListener() {} };
            if (sel === '#cScaleNote') return { value: "comes up to Rook's knee", addEventListener() {} };
            if (sel === '#cExprCues') return { value: 'ears perk up', addEventListener() {} };
            return { addEventListener() {}, value: '', checked: false };
        },
        querySelectorAll(sel) {
            if (sel === '[data-card-scale]') {
                return [{ dataset: { cardScale: 'tiny' }, classList: { contains: c => c === 'is-active' }, addEventListener() {} }];
            }
            if (sel === '[data-mood-words]') {
                return [{ dataset: { moodWords: 'ref_smiling' }, value: 'chuffed, beaming', addEventListener() {} }];
            }
            return [];
        },
    });

    const body1 = makeCardBody();
    const state1 = { editingCardUid: 0, editingCardBook: '', editingDraft: null, draftNewEntry: null, aiDraftState: null, cardExprOpen: true, cardExprSel: 'ref_terrified', showScaleNote: false };
    renderCardsTab({
        bodyEl: body1, store, toast: () => {}, openModal: () => {}, voices: null,
        painter: stubPainter, continuity: null,
        onSaveBook: async () => { savedBooks++; return { stamp: 'b2' }; },
        onSaveMeta: async () => ({}), state: state1,
    });

    // Non-ref copy verbatim + XSS escaping + 5-tile contact sheet captions & Size radiogroup
    assert.ok(body1.innerHTML.includes("Your image model can&#39;t paint from a reference. Set Standard image model to Auto in the AI tab.")
        || body1.innerHTML.includes("Your image model can't paint from a reference. Set Standard image model to Auto in the AI tab."));
    assert.ok(body1.innerHTML.includes('Expression portraits (1/5)'));
    const tileKeys = [...body1.innerHTML.matchAll(/data-expr-tile="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(tileKeys, ['ref_smiling', 'ref_angry', 'ref_scared', 'ref_terrified', 'ref_up'], 'contact sheet must follow UX display order');
    const moodKeys = [...body1.innerHTML.matchAll(/data-mood-words="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(moodKeys, ['ref_smiling', 'ref_angry', 'ref_scared', 'ref_terrified', 'ref_up'], 'nested Mood words must follow UX display order');
    assert.ok(body1.innerHTML.includes('>Very Scared<'), 'contact tile caption must use short label before " / "');
    assert.ok(body1.innerHTML.includes('Very Scared / Upset'), 'selected divider must show full label');
    assert.ok(body1.innerHTML.includes('/guide#cast-portraits'));
    assert.ok(body1.innerHTML.includes('/guide#expression-portraits'));
    assert.ok(body1.innerHTML.includes('/guide#character-size'));
    assert.ok(body1.innerHTML.includes('Tiny / Pet'));
    assert.ok(body1.innerHTML.includes('Compared to (optional)'));
    assert.equal(body1.innerHTML.includes('<img src=x onerror='), false, 'XSS in card name must be escaped');
    assert.equal(body1.innerHTML.includes('<script>x</script>'), false, 'XSS in scale note must be escaped');
    assert.equal(body1.innerHTML.includes('<b>ears</b>'), false, 'XSS in expression cues must be escaped');

    // saveCardBeforePaint flushes dirty Appearance, Size, Expression cues, and Mood words before painting
    await paintClick();
    assert.equal(savedBooks, 1, 'saveCardBeforePaint must save dirty card before painting');
    assert.equal(paintCalls.length, 1);
    const savedCard = store.state.session.bookData.entries[0];
    assert.equal(savedCard.depart_looks, 'updated brass goggles');
    assert.equal(savedCard.depart_scale, 'tiny');
    assert.equal(savedCard.depart_scale_note, "comes up to Rook's knee");
    assert.equal(savedCard.depart_expression_cues, 'ears perk up');
    assert.deepEqual(savedCard.depart_mood_words, { ref_smiling: 'chuffed, beaming' });
    assert.equal(savedCard.depart_portrait?.url, 'user/images/Narrator/mira.jpg', 'live portrait must be preserved');

    // Painter offline renders /help#painting link
    refState = { offline: true, refsEnabled: false, offReason: 'model' };
    const body2 = makeCardBody();
    renderCardsTab({
        bodyEl: body2, store, toast: () => {}, openModal: () => {}, voices: null,
        painter: stubPainter, continuity: null,
        onSaveBook: async () => ({ stamp: 'b3' }), onSaveMeta: async () => ({}), state: state1,
    });
    assert.ok(body2.innerHTML.includes('/help#painting'));
    assert.ok(body2.innerHTML.includes('Set up painting'));

    // Clean-card saveCardBeforePaint skips redundant onSaveBook when form equals stored entry
    refState = { offline: false, refsEnabled: true, offReason: '' };
    const cleanBody = makeCardBody();
    const savedNow = store.state.session.bookData.entries[0];
    const cleanOrigQs = cleanBody.querySelector.bind(cleanBody);
    cleanBody.querySelector = (sel) => {
        if (sel === '#cContent') return { value: savedNow.content || '', addEventListener() {} };
        return cleanOrigQs(sel);
    };
    renderCardsTab({
        bodyEl: cleanBody, store, toast: () => {}, openModal: () => {}, voices: null,
        painter: stubPainter, continuity: null,
        onSaveBook: async () => { savedBooks++; return { stamp: 'b4' }; },
        onSaveMeta: async () => ({}), state: state1,
    });
    const savesBefore = savedBooks;
    await paintClick();
    assert.equal(savedBooks, savesBefore, 'saveCardBeforePaint must skip save round-trip when card is clean');

    // Rejected portrait URL omits empty <img src=""> and readOnlyTry disables #cExprCues / [data-mood-words] / #cardPoseFile
    store.state.session.tryId = 'try-ro';
    store.state.session.extraBooksData = new Map([['Shared Lore', {
        data: {
            entries: {
                5: {
                    uid: 5, comment: 'Rook', key: ['Rook'], depart_type: 'character',
                    depart_portrait: { url: '/user/images/x.svg' },
                    depart_expression_cues: 'squints',
                    depart_mood_words: { ref_smiling: 'chuckle' },
                },
            },
        },
    }]]);
    const roBody = makeCardBody();
    renderCardsTab({
        bodyEl: roBody, store, toast: () => {}, openModal: () => {}, voices: null,
        painter: stubPainter, continuity: null,
        onSaveBook: async () => ({}), onSaveMeta: async () => ({}),
        state: { editingCardUid: 5, editingCardBook: 'Shared Lore', editingDraft: null, draftNewEntry: null, aiDraftState: null, cardExprOpen: true, cardExprSel: '', showScaleNote: false },
    });
    assert.equal(roBody.innerHTML.includes('<img id="cardPortraitImg"'), false, 'rejected portrait URL must render empty fallback instead of <img src="">');
    assert.match(roBody.innerHTML, /id="cardPoseFile"[^>]*disabled/);
    assert.match(roBody.innerHTML, /id="cExprCues"[^>]*disabled/);
    assert.match(roBody.innerHTML, /data-mood-words="ref_smiling"[^>]*disabled/);

    // Double-click commit guard + consumed recovery when persistBook fails after paintCommitStaged
    const hex32 = 'b1c2d3e4f5061728394a5b6c7d8e9f01';
    const failStore = createStore({ storage: null });
    failStore.beginSession({
        avatar: 'Narrator.png', file: 'Guard', character: { name: 'Narrator' }, book: 'Chat Book Guard',
        bookData: { entries: { 0: { uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character', depart_portrait: { url: 'user/images/Narrator/mira.jpg' } } } },
        lines: [{ chat_metadata: { depart: { playerName: 'Clara' } } }, { is_user: false, mes: 'Mira stands.' }],
    });
    let commitApiCalls = 0;
    const deletedDisk = [];
    const failPainter = createPainterController({
        store: failStore,
        api: {
            paintPing: async () => ({ available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 4, loraChars: [] }),
            paintStart: async () => ({ job: 'j-fail' }),
            paintStatus: async () => ({ phase: 'done', endedAt: Date.now(), results: [{ id: 'p1', url: `api/relay/paint/staged/${hex32}.jpg`, seed: 1 }] }),
            paintCommitStaged: async ({ keepUrls }) => {
                commitApiCalls++;
                await new Promise(r => setTimeout(r, 10));
                return { ok: true, committed: { [keepUrls[0]]: 'user/images/Narrator/disk-orphan.jpg' } };
            },
            paintDiscardStaged: async () => ({ ok: true }),
            deleteImage: async ({ path }) => { deletedDisk.push(path); return { ok: true }; },
        },
        toast: () => {},
        bannerEl: { hidden: true }, bannerTextEl: { textContent: '' }, bannerCancelBtn: null, lightboxEl: null,
        runFaithfulHelper: async () => 'ok',
        persistStory: async () => ({ ok: true }),
        persistBook: async () => { throw new Error('disk full'); },
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });
    const outCommit = await failPainter.commitStagedPortraits({
        cardUid: 0, bookName: '',
        picks: [{ slotKey: 'ref_smiling', label: 'Smiling', url: `api/relay/paint/staged/${hex32}.jpg` }],
    });
    assert.equal(commitApiCalls, 1);
    assert.equal(outCommit.consumed, true, 'post-commit book save failure must signal consumed: true');
    assert.ok(deletedDisk.includes('user/images/Narrator/disk-orphan.jpg'), 'orphaned committed disk file must be unlinked on book save failure');

    // 7. Optimistic debounced flipPassageImage: rapid flips update immediately without blocking, coalesce into 1 save, and skip save on net-zero flip
    const flipStore = createStore({ storage: null });
    flipStore.beginSession({
        avatar: 'Narrator.png',
        file: 'LongStory',
        lines: [
            { chat_metadata: { depart: {} } },
            {
                is_user: false,
                mes: 'A lantern flickers.',
                extra: {
                    media_index: 2,
                    media: [
                        { url: 'user/images/Narrator/depart-1.jpg' },
                        { url: 'user/images/Narrator/depart-2.jpg' },
                        { url: 'user/images/Narrator/depart-3.jpg' },
                    ],
                },
            },
        ],
    });
    let persistCalls = 0;
    const renderCalls = [];
    const flipPainter = createPainterController({
        store: flipStore,
        api: {},
        toast: () => {},
        bannerEl: { hidden: true }, bannerTextEl: { textContent: '' }, bannerCancelBtn: null, lightboxEl: null,
        runFaithfulHelper: async () => '',
        persistStory: async () => { persistCalls++; return { stamp: `s${persistCalls}` }; },
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: (onlyIdx) => renderCalls.push(onlyIdx),
        pollMs: 0,
        flipSaveDelayMs: 30,
    });
    // Flip back then forward to original index -> 0 saves!
    flipPainter.flipPassageImage(0, -1);
    assert.equal(flipStore.state.session.lines[1].extra.media_index, 1);
    flipPainter.flipPassageImage(0, 1);
    assert.equal(flipStore.state.session.lines[1].extra.media_index, 2);
    await new Promise(r => setTimeout(r, 60));
    assert.equal(persistCalls, 0, 'net-zero flip back to original index must trigger 0 story saves');
    // 2 rapid flips -> instant sync UI updates, targeted single-passage render(0), and 1 coalesced save!
    flipPainter.flipPassageImage(0, -1);
    flipPainter.flipPassageImage(0, -1);
    assert.equal(flipStore.state.session.lines[1].extra.media_index, 0);
    assert.deepEqual(renderCalls, [0, 0, 0, 0], 'flipPassageImage must request targeted single-passage render');
    assert.equal(persistCalls, 0, 'debounce must not save synchronously during rapid flips');
    await new Promise(r => setTimeout(r, 70));
    assert.equal(persistCalls, 1, 'rapid flips must coalesce into exactly 1 story save');
});

test('paintPassage + (sourceIndex) and Repaint preserve prompt, See title, slot, and refs without LLM roundtrip (Try & normal)', async () => {
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'TryStory',
        tryId: 'try-paint-reuse-1',
        character: { name: 'Narrator' },
        book: 'Chat Book',
        bookData: { entries: {} },
        lines: [
            { chat_metadata: { depart: { playerName: 'Clara' } } },
            { is_user: false, mes: 'Rain taps against the glass while a candle flickers.' },
        ],
    });
    let helperCalls = 0;
    const dispatched = [];
    let picSeq = 0;
    const painter = createPainterController({
        store,
        api: {
            paintPing: async () => ({ available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 4, loraChars: [] }),
            paintStart: async (payload) => {
                dispatched.push(payload);
                return { job: `j-${++picSeq}` };
            },
            paintStatus: async ({ job }) => ({
                phase: 'done',
                endedAt: Date.now(),
                results: [{ id: dispatched[dispatched.length - 1].items[0].id, url: `/api/relay/memory/try-paint-reuse-1/${job}.jpg`, seed: 100 + picSeq }],
            }),
            deleteImage: async () => ({ ok: true }),
        },
        toast: () => {},
        bannerEl: { hidden: true }, bannerTextEl: { textContent: '' }, bannerCancelBtn: null, lightboxEl: null,
        runFaithfulHelper: async () => {
            helperCalls++;
            return 'Over-the-shoulder view of a lantern glowing beside a rain-streaked window.';
        },
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });

    // 1. Inside a Try: See paints Picture 1 (1 helper call) -> hitting + (sourceIndex: 0) reuses exact prompt with 0 helper calls!
    await painter.paintPassage(0, { seeText: 'Lantern beside rain-streaked window', mature: false });
    assert.equal(helperCalls, 1);
    const firstMedia = store.state.session.lines[1].extra.media;
    assert.equal(firstMedia.length, 1);
    assert.equal(firstMedia[0].title, 'Lantern beside rain-streaked window');
    assert.match(firstMedia[0].prompt, /rain-streaked window/);

    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0 });
    assert.equal(helperCalls, 1, 'hitting + on an existing picture must reuse saved prompt without calling LLM');
    const afterAdd = store.state.session.lines[1].extra.media;
    assert.equal(afterAdd.length, 2);
    assert.equal(afterAdd[1].title, 'Lantern beside rain-streaked window');
    assert.equal(afterAdd[1].prompt, firstMedia[0].prompt, '+ must preserve the exact visual prompt in a Try');
    assert.equal(dispatched[1].items[0].prompt, dispatched[0].items[0].prompt);
    assert.equal(dispatched[1].items[0].refs, false);

    // 2. Outside a Try with refs, excludeNames, poseOverrides: + preserves all, and entering a Try strips [ref:...] cleanly
    store.state.session.tryId = '';
    store.state.session.lines[1].extra.media = [{
        url: 'user/images/Narrator/p1.jpg',
        type: 'image',
        title: 'Mira smiling by the hearth',
        depart: true,
        prompt: 'Cinematic still of Mira smiling [ref:Mira=user/images/Narrator/mira.jpg]',
        slot: 'standard',
        refs: true,
        excludeNames: ['Rook'],
        poseOverrides: { mira: 'ref_smiling' },
    }];
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0 });
    assert.equal(helperCalls, 1, '+ outside Try must also reuse prompt with 0 LLM calls');
    assert.equal(dispatched[2].items[0].refs, true);
    assert.deepEqual(dispatched[2].items[0].exclude_names, ['Rook']);
    assert.deepEqual(dispatched[2].items[0].pose_overrides, { mira: 'ref_smiling' });
    assert.match(dispatched[2].items[0].prompt, /\[ref:Mira=/);

    // Repaint in place also reuses prompt with 0 LLM calls
    await painter.paintPassage(0, { replaceIndex: 0 });
    assert.equal(helperCalls, 1, 'Repaint must reuse saved prompt with 0 LLM calls');
    assert.equal(store.state.session.lines[1].extra.media.length, 2);

    // Entering a Try and hitting + on a ref-tagged picture strips [ref:...] and forces refs=false
    store.state.session.tryId = 'try-strip-2';
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0 });
    assert.equal(helperCalls, 1);
    assert.equal(dispatched[4].items[0].refs, false);
    assert.equal(dispatched[4].items[0].prompt.includes('[ref:'), false, 'Try + reuse must strip portrait [ref:...] tags');
    assert.equal(dispatched[4].items[0].exclude_names, undefined);
    assert.equal(dispatched[4].items[0].pose_overrides, undefined);

    // 3. Legacy picture without saved prompt still preserves title & mature slot on + via fallback composeVisualPrompt
    store.state.session.lines[1].extra.media = [{
        url: 'user/images/Narrator/legacy.jpg',
        type: 'image',
        title: 'Moonlit courtyard',
        slot: 'mature',
    }];
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0 });
    assert.equal(dispatched[5].items[0].slot, 'mature');
    assert.match(dispatched[5].items[0].prompt, /Moonlit courtyard/);
});

test('Guided + (Tweak) passage pictures: scene_tweak, prompt steering, Try/mature fallback, Advanced prompt edit & AI rewrite', async () => {
    // 1. Pure helper checks: applyGuidedNoteToPrompt & extractRefTags
    const stylePrefix = 'Candid 35mm motion-picture film still, subtle natural film grain';
    const basePrompt = `${stylePrefix}, Medium shot inside a cottage. Mira frowns beside the hearth. [ref: Mira = user/images/Narrator/mira.jpg]`;
    assert.deepEqual(extractRefTags(basePrompt), ['[ref: Mira = user/images/Narrator/mira.jpg]']);

    const upgraded = applyGuidedNoteToPrompt(basePrompt, 'warmer firelight, Mira smiling softly', {
        stylePrefix,
        extraRefs: ['[ref: Mira = user/images/Narrator/mira_smile.jpg]', '[ref: Bram = user/images/Narrator/bram.jpg]'],
    });
    assert.ok(upgraded.startsWith(`${stylePrefix}, warmer firelight, Mira smiling softly. Medium shot inside a cottage.`));
    assert.ok(upgraded.includes('[ref: Mira = user/images/Narrator/mira_smile.jpg]'));
    assert.ok(!upgraded.includes('mira.jpg]'), 'upgraded expression portrait must replace duplicate base ref for same character');
    assert.ok(upgraded.includes('[ref: Bram = user/images/Narrator/bram.jpg]'));

    const stripped = applyGuidedNoteToPrompt(basePrompt, 'cooler moonlight', { stylePrefix, stripRefs: true });
    assert.equal(stripped.includes('[ref:'), false);
    assert.ok(stripped.startsWith(`${stylePrefix}, cooler moonlight.`));

    const longBody = `${stylePrefix}, ${'A long descriptive sentence about oak shelves and lanterns. '.repeat(40)} [ref: Mira = user/images/Narrator/mira.jpg]`;
    const bounded = applyGuidedNoteToPrompt(longBody, 'brighter gold glow', { stylePrefix, maxLen: 260 });
    assert.ok(bounded.length <= 260);
    assert.ok(bounded.includes('brighter gold glow'));
    assert.ok(bounded.endsWith('[ref: Mira = user/images/Narrator/mira.jpg]'), 'budget trimming must never cut trailing ref tags');

    // 2. Full controller workflow: scene_tweak, Try new-shot, Advanced prompt edit, AI rewrite, Replace vs Add, empty validation
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'MainStory',
        character: { name: 'Narrator' },
        book: 'Chat Book',
        bookData: {
            entries: {
                1: {
                    uid: 1,
                    comment: 'Mira',
                    depart_type: 'character',
                    key: ['Mira'],
                    content: 'Young lantern maker.',
                    depart_looks: 'Dark braid, wool cloak.',
                    depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                    depart_pose_portraits: { ref_smiling: { url: 'user/images/Narrator/mira_smile.jpg' } },
                },
                2: {
                    uid: 2,
                    comment: 'Bram',
                    depart_type: 'character',
                    key: ['Bram'],
                    content: 'Harbour watchman.',
                    depart_looks: 'Grey beard, brass coat.',
                    depart_portrait: { url: 'user/images/Narrator/bram.jpg' },
                },
            },
        },
        lines: [
            { chat_metadata: { depart: { playerName: 'Clara' } } },
            {
                is_user: false,
                mes: 'Mira watches the hearth embers beside a quiet table.',
                extra: {
                    media: [{
                        url: 'user/images/Narrator/p1.jpg',
                        type: 'image',
                        title: 'Mira by the hearth',
                        depart: true,
                        prompt: basePrompt,
                        slot: 'standard',
                        refs: true,
                    }],
                    media_index: 0,
                },
            },
        ],
    });

    let helperCalls = 0;
    let lastHelperPrompt = '';
    const dispatched = [];
    const toasts = [];
    const openedModals = [];
    let picSeq = 0;

    const makeMockModalBody = (html) => {
        const noteEl = { value: '', placeholder: '', addEventListener: () => {} };
        const promptEl = { value: '', placeholder: '', addEventListener: () => {} };
        const rewriteEl = html.includes('guidedPaintRewriteAi') ? { checked: false, addEventListener: () => {} } : null;
        const modeBtns = html.includes('data-guide-mode')
            ? [
                { dataset: { guideMode: 'edit' }, classList: { toggle: () => {} }, setAttribute: () => {}, addEventListener: () => {} },
                { dataset: { guideMode: 'new' }, classList: { toggle: () => {} }, setAttribute: () => {}, addEventListener: () => {} },
            ]
            : [];
        const modeHint = html.includes('guidedPaintModeHint') ? { textContent: '' } : null;
        return {
            noteEl,
            promptEl,
            rewriteEl,
            modeBtns,
            body: {
                querySelector: (sel) => {
                    if (sel === '#guidedPaintNote') return noteEl;
                    if (sel === '#guidedPaintPrompt') return promptEl;
                    if (sel === '#guidedPaintRewriteAi') return rewriteEl;
                    if (sel === '#guidedPaintModeHint') return modeHint;
                    return null;
                },
                querySelectorAll: (sel) => (sel === '[data-guide-mode]' ? modeBtns : []),
            },
        };
    };

    const painter = createPainterController({
        store,
        api: {
            listImageModels: async () => ({ standard: [], nsfw: [] }),
            paintPing: async () => ({ available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6, loraChars: [] }),
            paintStart: async (payload) => {
                dispatched.push(payload);
                return { job: `g-${++picSeq}` };
            },
            paintStatus: async ({ job }) => ({
                phase: 'done',
                endedAt: Date.now(),
                results: [{ id: dispatched[dispatched.length - 1].items[0].id, url: `user/images/Narrator/${job}.jpg`, seed: 200 + picSeq }],
            }),
            deleteImage: async () => ({ ok: true }),
        },
        toast: (msg, kind) => toasts.push({ msg, kind }),
        openModal: (cfg) => {
            const mock = makeMockModalBody(cfg.bodyHtml);
            let closed = false;
            const close = () => { closed = true; };
            cfg.onMount?.(mock.body, { close });
            const rec = { cfg, mock, isClosed: () => closed, close };
            openedModals.push(rec);
            return true;
        },
        bannerEl: { hidden: true }, bannerTextEl: { textContent: '' }, bannerCancelBtn: null, lightboxEl: null,
        runFaithfulHelper: async ({ prompt }) => {
            helperCalls++;
            lastHelperPrompt = prompt;
            return 'Warm candlelit medium shot of Mira smiling softly beside the glowing hearth.';
        },
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });
    await painter.refreshImageModels();

    // 2a. Open Guided modal -> empty submit blocked with toast, then submit Edit this picture (+)
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    assert.equal(openedModals.length, 1);
    assert.equal(openedModals[0].mock.modeBtns.length, 2, 'standard ref-capable picture offers Edit this picture & New shot');
    assert.equal(openedModals[0].mock.promptEl.value, `${stylePrefix}, Medium shot inside a cottage. Mira frowns beside the hearth.`);

    const addBtn = openedModals[0].cfg.buttons.find(b => b.label === 'Paint another (+)');
    addBtn.onClick(openedModals[0].close);
    assert.equal(openedModals[0].isClosed(), false, 'empty note with unchanged prompt must keep modal open');
    assert.match(toasts.at(-1).msg, /Describe what should change/);
    assert.equal(dispatched.length, 0);

    openedModals[0].mock.noteEl.value = 'warmer firelight, make Mira smile softly';
    addBtn.onClick(openedModals[0].close);
    assert.equal(openedModals[0].isClosed(), true);
    await new Promise(r => setTimeout(r, 25));

    assert.equal(helperCalls, 0, 'scene_tweak must run directly on warm painter with 0 LLM calls');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].items[0].edit_mode, 'scene_tweak');
    assert.equal(dispatched[0].items[0].refs, true);
    assert.ok(dispatched[0].items[0].prompt.includes('[ref: Scene = user/images/Narrator/p1.jpg]'));
    assert.ok(dispatched[0].items[0].prompt.includes('[ref: Mira = user/images/Narrator/mira_smile.jpg]'), 'named character mood resolves smiling portrait as secondary ref');

    const mediaAfterEdit = store.state.session.lines[1].extra.media;
    assert.equal(mediaAfterEdit.length, 2);
    assert.equal(mediaAfterEdit[1].prompt.includes('[ref: Scene ='), false, 'saved item.prompt must NEVER store transient [ref: Scene = ...]');
    assert.ok(mediaAfterEdit[1].prompt.includes('warmer firelight, make Mira smile softly'));
    assert.ok(mediaAfterEdit[1].prompt.includes('[ref: Mira = user/images/Narrator/mira_smile.jpg]'));

    // Subsequent plain + on tweaked picture #2 reuses clean savedPrompt with 0 LLM calls & no edit_mode
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 1 });
    assert.equal(helperCalls, 0);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].items[0].edit_mode, undefined);
    assert.equal(dispatched[1].items[0].prompt, mediaAfterEdit[1].prompt);

    // 2b. Replace current in scene_tweak replaces in place without growing media array
    const lenBeforeReplace = store.state.session.lines[1].extra.media.length;
    await painter.paintPassage(0, {
        replaceIndex: 1,
        sourceIndex: 1,
        guideNote: 'add a brass lantern on the table',
        guideMode: 'edit',
    });
    assert.equal(store.state.session.lines[1].extra.media.length, lenBeforeReplace);
    assert.equal(dispatched[2].items[0].edit_mode, 'scene_tweak');
    assert.ok(dispatched[2].items[0].prompt.includes('[ref: Scene = user/images/Narrator/g-1.jpg]'));

    // 2c. Advanced direct prompt edit drops removed character ref (Mira) and attaches newly named character ref (Bram) with 0 LLM calls
    await painter.paintPassage(0, {
        replaceIndex: null,
        sourceIndex: 0,
        customPrompt: 'Wide shot of Bram checking a brass lantern by the stone quay.',
        guideMode: 'new',
    });
    assert.equal(helperCalls, 0);
    assert.equal(dispatched[3].items[0].edit_mode, undefined);
    assert.equal(dispatched[3].items[0].prompt.includes('[ref: Mira ='), false);
    assert.ok(dispatched[3].items[0].prompt.includes('[ref: Bram = user/images/Narrator/bram.jpg]'));

    // 2d. Advanced Rewrite with story AI calls runFaithfulHelper once with previous prompt + note
    await painter.paintPassage(0, {
        replaceIndex: null,
        sourceIndex: 0,
        guideNote: 'make it candlelit and gentler',
        guideMode: 'new',
        rewriteWithAi: true,
    });
    assert.equal(helperCalls, 1);
    assert.match(lastHelperPrompt, /Previous visual description/);
    assert.match(lastHelperPrompt, /make it candlelit and gentler/);

    // 2e. Inside a Try: modal hides Edit-this-picture toggle and dispatches New shot with refs=false, 0 LLM calls
    store.state.session.tryId = 'try-guided-1';
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    assert.equal(openedModals.length, 2);
    assert.equal(openedModals[1].mock.modeBtns.length, 0, 'Try mode must not offer Edit this picture ref mode');
    openedModals[1].mock.noteEl.value = 'more mist outside the window';
    openedModals[1].cfg.buttons.find(b => b.label === 'Paint another (+)').onClick(openedModals[1].close);
    await new Promise(r => setTimeout(r, 25));

    assert.equal(helperCalls, 1, 'Try guided + must still avoid LLM roundtrip');
    assert.equal(dispatched[5].items[0].refs, false);
    assert.equal(dispatched[5].items[0].edit_mode, undefined);
    assert.equal(dispatched[5].items[0].prompt.includes('[ref:'), false);
    assert.match(dispatched[5].items[0].prompt, /more mist outside the window/);

    // 2f. Mature slot hides AI rewrite toggle in modal
    store.state.session.tryId = '';
    store.state.session.lines[1].extra.media[0].slot = 'mature';
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    assert.equal(openedModals.length, 3);
    assert.equal(openedModals[2].mock.modeBtns.length, 0);
    assert.equal(openedModals[2].mock.rewriteEl, null, 'Mature slot must hide story AI rewrite toggle');
});

test('Painter & Cards UI Gates: commitStagedPortraits Try block, upload/removePlayerPortrait, openGuidedPaintModal interactions, PORTRAIT_FRAMINGS, and clearCardEdit src-scrub', async () => {
    const { openPortraitStudio, mountExpressionBox, renderExpressionBox, expressionSheetModel } = await import('../web/js/portrait-studio.js');
    const { createTools } = await import('../web/js/tools.js');
    const { renderCardsTab } = await import('../web/js/tools-cards.js');
    const { STANDARD_EXPRESSION_PRESETS } = await import('../shared/lib/pictures.js');

    const hex32 = 'c1d2e3f405162738495a6b7c8d9e0f12';
    const fakePng = {
        size: 16,
        type: 'image/png',
        arrayBuffer: async () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]).buffer,
    };

    // 1. commitStagedPortraits Try-blocked (bookName: 'shared'), uploadPlayerPortrait lifecycle, and removePlayerPortrait lifecycle
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Harbour',
        tryId: 'try-port-1',
        character: { name: 'Narrator' },
        book: 'Chat Book Harbour',
        bookData: {
            entries: {
                0: {
                    uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character',
                    depart_looks: 'brass goggles', depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                },
            },
        },
        lines: [
            { chat_metadata: { depart: { playerName: 'Clara' } } },
            {
                is_user: false,
                mes: 'Mira stands by the lantern.',
                extra: {
                    media: [{
                        url: 'user/images/Narrator/p1.jpg',
                        type: 'image',
                        title: 'Mira by the lantern',
                        depart: true,
                        prompt: 'Candid 35mm film still, Mira by the lantern. [ref: Mira = user/images/Narrator/mira.jpg]',
                        slot: 'standard',
                        refs: true,
                    }],
                    media_index: 0,
                },
            },
        ],
    });

    const toasts = [];
    const deletedUrls = [];
    let uploadCalls = 0;
    let commitCalls = 0;
    let failUpload = false;
    let switchDuringUpload = false;
    let persistStoryMode = 'ok';
    let commitMapMode = 'ok';
    const dispatched = [];
    let helperCalls = 0;
    let picSeq = 0;

    const modals = [];
    const painter = createPainterController({
        store,
        api: {
            listImageModels: async () => ({ standard: [], nsfw: [] }),
            paintPing: async () => ({ available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 4, loraChars: [] }),
            uploadImage: async () => {
                uploadCalls++;
                if (failUpload) throw new Error('Upload failed');
                const url = `user/images/Narrator/player-up-${uploadCalls}.png`;
                if (switchDuringUpload) {
                    switchDuringUpload = false;
                    store.beginSession({
                        avatar: 'Narrator.png',
                        file: 'OtherStory',
                        lines: [{ chat_metadata: { depart: { playerName: 'Other' } } }],
                    });
                }
                return { ok: true, url };
            },
            deleteImage: async ({ path: p }) => { deletedUrls.push(p); return { ok: true }; },
            paintCommitStaged: async ({ keepUrls }) => {
                commitCalls++;
                if (commitMapMode === 'expired') return { ok: true, committed: {} };
                return { ok: true, committed: Object.fromEntries(keepUrls.map((u, i) => [u, `user/images/Narrator/staged-commit-${i}.jpg`])) };
            },
            paintDiscardStaged: async () => ({ ok: true }),
            paintStart: async (payload) => { dispatched.push(payload); return { job: `gp-${++picSeq}` }; },
            paintStatus: async ({ job }) => ({
                phase: 'done',
                endedAt: Date.now(),
                results: [{ id: dispatched.at(-1).items[0].id, url: `user/images/Narrator/${job}.jpg`, seed: 77 }],
            }),
            paintCancel: async () => ({ ok: true, results: [] }),
        },
        toast: (m, k) => toasts.push({ m, k }),
        openModal: (cfg) => {
            const body = makeHtmlContainer('div');
            body.innerHTML = cfg.bodyHtml || '';
            let closed = false;
            let activeBtns = cfg.buttons || [];
            const modalApi = {
                footerEl: makeHtmlContainer('div'),
                setTitle() {},
                setButtons(btns) { activeBtns = btns; },
                close() { closed = true; cfg.onClose?.(); },
            };
            cfg.onMount?.(body, modalApi);
            const rec = { cfg, body, getButtons: () => activeBtns, isClosed: () => closed, close: modalApi.close };
            modals.push(rec);
            return true;
        },
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        bannerCancelBtn: null,
        lightboxEl: null,
        runFaithfulHelper: async () => {
            helperCalls++;
            return 'Warm rewritten scene of Mira smiling beside a brass lantern.';
        },
        persistStory: async () => {
            if (persistStoryMode === 'conflict') return { stamp: 's-conf', conflicted: true };
            return { stamp: 's-ok' };
        },
        persistBook: async () => ({ stamp: 'b-ok' }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 0,
    });
    await painter.refreshImageModels();

    // commitStagedPortraits blocked in Try (including bookName: 'shared')
    const tryBlocked = await painter.commitStagedPortraits({
        cardUid: 0,
        bookName: 'shared',
        picks: [{ slotKey: 'ref_smiling', label: 'Smiling', url: `api/relay/paint/staged/${hex32}.jpg` }],
    });
    assert.equal(tryBlocked.status, 'blocked');
    assert.equal(commitCalls, 0);
    assert.match(toasts.at(-1).m, /Exit Try to paint, tweak, or upload portraits/);

    // uploadPlayerPortrait blocked in Try
    let updatedCount = 0;
    await painter.uploadPlayerPortrait(fakePng, () => { updatedCount++; });
    assert.equal(uploadCalls, 0);
    assert.equal(updatedCount, 0);
    assert.match(toasts.at(-1).m, /Exit Try to upload a saved player portrait/);

    // Exit Try -> test commitStagedPortraits noop & expired staged URL
    store.state.session.tryId = '';
    const noopOut = await painter.commitStagedPortraits({ cardUid: 0, picks: [] });
    assert.equal(noopOut.status, 'noop');

    commitMapMode = 'expired';
    const expOut = await painter.commitStagedPortraits({
        cardUid: 0,
        picks: [{ slotKey: 'ref_smiling', label: 'Smiling', url: `api/relay/paint/staged/${hex32}.jpg` }],
    });
    assert.equal(expOut.status, 'error');
    assert.equal(expOut.consumed, true);
    assert.match(toasts.at(-1).m, /Staged portrait expired/);
    commitMapMode = 'ok';

    // uploadPlayerPortrait error toast
    failUpload = true;
    await painter.uploadPlayerPortrait(fakePng, () => { updatedCount++; });
    assert.equal(updatedCount, 0);
    assert.equal(toasts.at(-1).m, 'Upload failed');
    failUpload = false;

    // uploadPlayerPortrait post-save old-URL delete (upload 1 -> upload 2 replaces 1 & deletes old URL)
    await painter.uploadPlayerPortrait(fakePng, () => { updatedCount++; });
    const firstPlayerUrl = store.getMeta().portraits?.player?.url;
    assert.ok(firstPlayerUrl);
    assert.equal(updatedCount, 1);

    await painter.uploadPlayerPortrait(fakePng, () => { updatedCount++; });
    const secondPlayerUrl = store.getMeta().portraits?.player?.url;
    assert.notEqual(secondPlayerUrl, firstPlayerUrl);
    assert.ok(deletedUrls.includes(firstPlayerUrl), 'replacing player portrait must delete prior player portrait URL');
    assert.equal(updatedCount, 2);

    // removePlayerPortrait: conflict does NOT delete image; normal remove deletes image and clears portraits
    persistStoryMode = 'conflict';
    const delCountBeforeConflict = deletedUrls.length;
    await painter.removePlayerPortrait(() => { updatedCount++; });
    assert.equal(deletedUrls.length, delCountBeforeConflict, 'conflicted removePlayerPortrait must not delete live image');
    assert.equal(updatedCount, 3);
    // Simulate 409 server reload restoring live player portrait before next remove attempt
    store.getMeta().portraits = { player: { url: secondPlayerUrl } };

    persistStoryMode = 'ok';
    await painter.removePlayerPortrait(() => { updatedCount++; });
    assert.equal(store.getMeta().portraits, undefined);
    assert.ok(deletedUrls.includes(secondPlayerUrl), 'successful removePlayerPortrait must delete old image URL');
    assert.equal(toasts.at(-1).m, 'Player portrait removed');
    assert.equal(updatedCount, 4);

    // removePlayerPortrait when no portrait exists is a clean no-op
    await painter.removePlayerPortrait(() => { updatedCount++; });
    assert.equal(updatedCount, 4);

    // uploadPlayerPortrait stale-gen orphan delete when story switches mid-upload
    switchDuringUpload = true;
    await painter.uploadPlayerPortrait(fakePng, () => { updatedCount++; });
    assert.equal(deletedUrls.at(-1), `user/images/Narrator/player-up-${uploadCalls}.png`, 'stale-gen player portrait upload must delete orphan');
    assert.equal(store.getMeta().portraits, undefined, 'stale-gen upload must not write to newly opened story');

    // Restore original story for openGuidedPaintModal interaction tests
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Harbour',
        character: { name: 'Narrator' },
        book: 'Chat Book Harbour',
        bookData: {
            entries: {
                0: {
                    uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character',
                    depart_looks: 'brass goggles', depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                },
            },
        },
        lines: [
            { chat_metadata: { depart: { playerName: 'Clara' } } },
            {
                is_user: false,
                mes: 'Mira stands by the lantern.',
                extra: {
                    media: [{
                        url: 'user/images/Narrator/p1.jpg',
                        type: 'image',
                        title: 'Mira by the lantern',
                        depart: true,
                        prompt: 'Candid 35mm film still, Mira by the lantern. [ref: Mira = user/images/Narrator/mira.jpg]',
                        slot: 'standard',
                        refs: true,
                    }],
                    media_index: 0,
                },
            },
        ],
    });

    // 2. openGuidedPaintModal: Cmd+Enter submit, Ctrl+Enter submit, prompt-edit flipping edit -> new, rewriteWithAi flipping edit -> new
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    const m1 = modals.at(-1);
    const m1Note = m1.body.querySelector('#guidedPaintNote');
    m1Note.value = 'warmer sunset light';
    const cmdEv = await m1Note.emit('keydown', { metaKey: true, key: 'Enter' });
    assert.equal(cmdEv.defaultPrevented, true);
    assert.equal(m1.isClosed(), true, 'Cmd+Enter must submit and close guided paint modal');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(dispatched.at(-1).items[0].edit_mode, 'scene_tweak');

    // Ctrl+Enter on promptEl submits
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    const m2 = modals.at(-1);
    m2.body.querySelector('#guidedPaintNote').value = 'add falling rain';
    const ctrlEv = await m2.body.querySelector('#guidedPaintPrompt').emit('keydown', { ctrlKey: true, key: 'Enter' });
    assert.equal(ctrlEv.defaultPrevented, true);
    assert.equal(m2.isClosed(), true, 'Ctrl+Enter on promptEl must submit guided paint modal');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(dispatched.at(-1).items[0].edit_mode, 'scene_tweak');

    // Prompt edit flips mode edit -> new and updates buttons + modeHint
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    const m3 = modals.at(-1);
    const m3EditBtn = m3.body.querySelector('[data-guide-mode="edit"]');
    const m3NewBtn = m3.body.querySelector('[data-guide-mode="new"]');
    const m3Hint = m3.body.querySelector('#guidedPaintModeHint');
    const m3Prompt = m3.body.querySelector('#guidedPaintPrompt');
    assert.equal(m3EditBtn.getAttribute('aria-checked'), 'true');
    m3Prompt.value = 'Wide oil painting of a misty harbour.';
    await m3Prompt.emit('input');
    assert.equal(m3EditBtn.getAttribute('aria-checked'), 'false');
    assert.equal(m3NewBtn.getAttribute('aria-checked'), 'true');
    assert.match(m3Hint.textContent, /fresh composition/);
    m3.getButtons().find(b => b.label === 'Replace current').onClick(m3.close);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(dispatched.at(-1).items[0].edit_mode, undefined, 'edited prompt must dispatch new shot (not scene_tweak)');

    // rewriteWithAi checkbox flips edit -> new; clicking Edit unchecks rewriteWithAi; re-checking flips back to new and calls runFaithfulHelper
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    const m4 = modals.at(-1);
    const m4EditBtn = m4.body.querySelector('[data-guide-mode="edit"]');
    const m4NewBtn = m4.body.querySelector('[data-guide-mode="new"]');
    const m4Rewrite = m4.body.querySelector('#guidedPaintRewriteAi');
    m4Rewrite.checked = true;
    await m4Rewrite.emit('change');
    assert.equal(m4NewBtn.getAttribute('aria-checked'), 'true');
    assert.equal(m4EditBtn.getAttribute('aria-checked'), 'false');
    await m4EditBtn.click();
    assert.equal(m4Rewrite.checked, false, 'switching back to Edit mode must uncheck rewriteWithAi');
    assert.equal(m4EditBtn.getAttribute('aria-checked'), 'true');
    m4Rewrite.checked = true;
    await m4Rewrite.emit('change');
    m4.body.querySelector('#guidedPaintNote').value = 'make it softer';
    m4.getButtons().find(b => b.label === 'Paint another (+)').onClick(m4.close);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(helperCalls, 1, 'rewriteWithAi submission must invoke runFaithfulHelper');
    assert.equal(dispatched.at(-1).items[0].edit_mode, undefined);

    // Legacy picture without saved prompt sets empty-prompt placeholder in openGuidedPaintModal
    store.state.session.lines[1].extra.media[0].prompt = '';
    await painter.paintPassage(0, { replaceIndex: null, sourceIndex: 0, guided: true });
    const mNoPrompt = modals.at(-1);
    assert.match(mNoPrompt.body.querySelector('#guidedPaintPrompt').placeholder, /No saved prompt/);
    mNoPrompt.close();

    // 3. portrait-studio.js PORTRAIT_FRAMINGS render check + mountExpressionBox coverage
    openPortraitStudio({
        openModal: (cfg) => {
            const body = makeHtmlContainer('div');
            const modalApi = { footerEl: makeHtmlContainer('div'), setTitle() {}, setButtons() {}, close() { cfg.onClose?.(); } };
            cfg.onMount?.(body, modalApi);
            modals.push({ cfg, body, close: modalApi.close });
            return true;
        },
        painter,
        store,
        toast: (m, k) => toasts.push({ m, k }),
        card: store.state.session.bookData.entries[0],
        cardUid: 0,
        bookName: '',
        mode: 'tweak',
        onUpdated: () => {},
    });
    const psHtml = modals.at(-1).body.innerHTML;
    assert.match(psHtml, /<option value="chest-up" selected>Chest-up \(default\)<\/option>/);
    assert.match(psHtml, /<option value="head-shoulders">Head &amp; shoulders<\/option>/);
    assert.match(psHtml, /<option value="full-body">Full body<\/option>/);
    modals.at(-1).close();

    // Exercise mountExpressionBox tile click, lightbox re-click, keep, discard
    const exprHost = makeHtmlContainer('div');
    const exprCard = store.state.session.bookData.entries[0];
    const exprModel = expressionSheetModel({
        slots: STANDARD_EXPRESSION_PRESETS,
        posePortraits: { ref_smiling: { url: 'user/images/Narrator/mira-smile.jpg' } },
        staged: { ref_angry: { url: `api/relay/paint/staged/${hex32}.jpg`, label: 'Angry' } },
    });
    exprHost.innerHTML = String(renderExpressionBox({ card: exprCard, slots: STANDARD_EXPRESSION_PRESETS, model: exprModel, open: true }));
    const exprState = { cardExprOpen: true, cardExprSel: 'ref_smiling' };
    const lbOpened = [];
    const discardedPoses = [];
    mountExpressionBox(exprHost, {
        store,
        painter: {
            getCardPosePortraits: () => ({ ref_smiling: { url: 'user/images/Narrator/mira-smile.jpg' } }),
            getStagedPoses: () => ({ ref_angry: { url: `api/relay/paint/staged/${hex32}.jpg`, label: 'Angry' } }),
            busyPoseKeys: () => [],
            discardStagedPoses: (_b, _u, keys) => discardedPoses.push(...keys),
            keepStagedPoses: async () => {},
            paintMissingExpressions: async () => {},
            removeCardPortrait: async () => {},
            uploadCardPortrait: async () => {},
        },
        toast: () => {},
        openModal: () => {},
        state: exprState,
        card: exprCard,
        cardUid: 0,
        bookName: '',
        slots: STANDARD_EXPRESSION_PRESETS,
        isTry: false,
        readOnly: false,
        blockedReason: '',
        rerender: () => {},
        openLightbox: (url) => lbOpened.push(url),
    });
    const boxEl = exprHost.querySelector('#cardExpressionsBox');
    const sheetDiv = boxEl.querySelector('[data-expr-sheet]');
    // Clicking already-selected filled tile opens lightbox
    await sheetDiv.emit('click', { target: { closest: (s) => (s === '[data-expr-tile]' ? { dataset: { exprTile: 'ref_smiling' } } : null) } });
    assert.deepEqual(lbOpened, ['user/images/Narrator/mira-smile.jpg']);
    // Clicking another tile selects it
    await sheetDiv.emit('click', { target: { closest: (s) => (s === '[data-expr-tile]' ? { dataset: { exprTile: 'ref_angry' } } : null) } });
    assert.equal(exprState.cardExprSel, 'ref_angry');
    // Clicking discard removes staged pose
    await sheetDiv.emit('click', { target: { closest: (s) => (s === '[data-expr-act]' ? { dataset: { exprAct: 'discard' }, disabled: false } : null) } });
    assert.deepEqual(discardedPoses, ['ref_angry']);

    // 4. tools-cards.js clearCardEdit .dep-contact-tile.is-new img src-scrub check (via createTools AND fallback)
    const scrubbedImgs = [];
    const discardedCards = [];
    let discardedVoiceCard = 0;
    const fakeNewTileImg = { removeAttribute: (attr) => { if (attr === 'src') scrubbedImgs.push('scrubbed'); } };
    let backBtnClick = null;
    const toolsBody = {
        innerHTML: '',
        querySelector(sel) {
            if (sel === '#btnCardBack') return { addEventListener: (ev, fn) => { if (ev === 'click') backBtnClick = fn; } };
            if (sel === '#storyCardsList') return { innerHTML: '', querySelectorAll: () => [] };
            return { addEventListener() {}, value: '', checked: false, querySelector: () => null, querySelectorAll: () => [] };
        },
        querySelectorAll(sel) {
            if (sel === '.dep-contact-tile.is-new img') return [fakeNewTileImg];
            return [];
        },
    };
    const tools = createTools({
        sheetEl: { hidden: true, querySelector: () => null },
        tabsEl: { querySelectorAll: () => [] },
        bodyEl: toolsBody,
        store,
        api: {},
        toast: () => {},
        openModal: () => {},
        voices: { discardStagedForCard: () => { discardedVoiceCard++; }, mountCardEditor: () => {}, mountRecent: () => {} },
        painter: {
            getCardPortrait: (c) => c.depart_portrait || null,
            getCardPosePortraits: () => ({}),
            getStagedPoses: () => ({ ref_smiling: { url: `api/relay/paint/staged/${hex32}.jpg` } }),
            busyPoseKeys: () => [],
            getExpressionSlots: () => STANDARD_EXPRESSION_PRESETS,
            portraitRefState: () => ({ offline: false, refsEnabled: true, offReason: '' }),
            discardStagedForCard: (b, u) => discardedCards.push([b, u]),
            renderPictureCardsSection: () => {},
        },
        continuity: null,
        onSaveMeta: async () => ({}),
        onSaveBook: async () => ({}),
        onSaveSettings: async () => {},
        onRefreshModels: async () => {},
        onSwitchModel: async () => {},
    });
    tools.openCard(0);
    scrubbedImgs.length = 0;
    discardedCards.length = 0;
    discardedVoiceCard = 0;
    assert.equal(typeof backBtnClick, 'function');
    backBtnClick();
    assert.equal(scrubbedImgs.length, 1, 'clearCardEdit on Back must scrub src on .dep-contact-tile.is-new img');
    assert.deepEqual(discardedCards, [['', 0]]);
    assert.equal(discardedVoiceCard, 1);

    // Standalone renderCardsTab fallback clearCardEdit (tools-cards.js:42-58) resets card state and discards staged media
    let fallbackBackClick = null;
    const fallbackState = {
        cardFilter: '',
        editingCardUid: 0,
        editingCardBook: '',
        editingDraft: { uid: 0, comment: 'Draft' },
        draftNewEntry: { uid: 0 },
        aiDraftState: { uid: 0 },
        cardExprOpen: true,
        cardExprSel: 'ref_smiling',
        showScaleNote: true,
    };
    renderCardsTab({
        bodyEl: {
            innerHTML: '',
            querySelector(sel) {
                if (sel === '#btnCardBack') return { addEventListener: (ev, fn) => { if (ev === 'click') fallbackBackClick = fn; } };
                if (sel === '#storyCardsList') return { innerHTML: '', querySelectorAll: () => [] };
                return { addEventListener() {}, value: '', checked: false, querySelector: () => null, querySelectorAll: () => [] };
            },
            querySelectorAll: () => [],
        },
        store,
        toast: () => {},
        openModal: () => {},
        voices: { discardStagedForCard: () => { discardedVoiceCard++; }, mountCardEditor: () => {}, mountRecent: () => {} },
        painter: {
            getCardPortrait: (c) => c.depart_portrait || null,
            getCardPosePortraits: () => ({}),
            getStagedPoses: () => ({}),
            busyPoseKeys: () => [],
            getExpressionSlots: () => STANDARD_EXPRESSION_PRESETS,
            portraitRefState: () => ({ offline: false, refsEnabled: true, offReason: '' }),
            discardStagedForCard: (b, u) => discardedCards.push([b, u]),
            renderPictureCardsSection: () => {},
        },
        continuity: null,
        onSaveBook: async () => ({}),
        onSaveMeta: async () => ({}),
        state: fallbackState,
    });
    fallbackBackClick();
    assert.equal(fallbackState.editingCardUid, null);
    assert.equal(fallbackState.editingDraft, null);
    assert.equal(fallbackState.cardExprOpen, false);
    assert.equal(fallbackState.showScaleNote, false);
    assert.equal(discardedCards.length, 2);
    assert.equal(discardedVoiceCard, 2);
});

test('Web Voice UI Gates: voiceUploadRequest error mapping, voice-studio-ui loadFailed/empty/summarizeRecipe, and voice-studio-modal generate/keep/library sanitization', async () => {
    const { createVoicesController } = await import('../web/js/voices.js');
    const { openVoiceStudioModal, openMyVoicesModal } = await import('../web/js/voice-studio-modal.js');

    // Audible 3s Float32Array for voice-upload decoding
    const sampleRate = 24000;
    const pcmLen = sampleRate * 3;
    const audibleMono = new Float32Array(pcmLen);
    for (let i = 0; i < pcmLen; i++) audibleMono[i] = 0.35 * Math.sin((2 * Math.PI * 330 * i) / sampleRate);

    class FakeDecodeAudioContext {
        constructor() { this.state = 'running'; this.sampleRate = sampleRate; this.destination = {}; }
        async resume() {}
        async close() {}
        async decodeAudioData() {
            const copy = new Float32Array(audibleMono);
            return { sampleRate, length: copy.length, numberOfChannels: 1, getChannelData: () => copy };
        }
        createBuffer() { return {}; }
        createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {} }; }
    }

    const fakeDoc = {
        hidden: false,
        createElement: (tag) => makeHtmlContainer(tag),
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        getElementById: () => null,
    };
    const fakeWin = {
        AudioContext: FakeDecodeAudioContext,
        addEventListener() {},
        removeEventListener() {},
    };

    await withMockGlobals({
        document: fakeDoc,
        window: fakeWin,
        AudioContext: FakeDecodeAudioContext,
    }, async () => {
        const store = createStore({ storage: null });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'Harbour',
            lines: [
                { chat_metadata: { integrity: 'int-vu-1', depart: { title: 'Harbour' } } },
                { is_user: false, mes: 'Waves roll beneath the pier.' },
            ],
        });

        let settingsBehavior = 'fail';
        let uploadBehavior = () => new Response(JSON.stringify({ ok: true, ticket: 'tk-up-1', wav: '', recipe: { source: 'upload' } }), { status: 200 });
        const voiceRequests = [];
        const voiceToasts = [];
        const openedModals = [];
        let confirmResult = true;

        const openModalHarness = (cfg) => {
            const body = makeHtmlContainer('div');
            body.innerHTML = cfg.bodyHtml || '';
            let closed = false;
            let activeBtns = cfg.buttons || [];
            const modalApi = {
                setButtons(btns) { activeBtns = btns; },
                close() { closed = true; cfg.onClose?.(); },
            };
            cfg.onMount?.(body, modalApi);
            const rec = { cfg, body, getButtons: () => activeBtns, isClosed: () => closed, close: modalApi.close };
            openedModals.push(rec);
            return true;
        };

        const voices = createVoicesController({
            store,
            api: {
                voicesRaw: async (payload) => {
                    voiceRequests.push(payload);
                    if (payload.action === 'settings') {
                        if (settingsBehavior === 'fail') throw new TypeError('network down');
                        if (settingsBehavior === 'empty-admin') {
                            return new Response(JSON.stringify({ available: false, libraryCount: 2, engine: { kind: 'none' } }), { status: 200 });
                        }
                        if (settingsBehavior === 'empty-member') {
                            return new Response(JSON.stringify({ available: false, libraryCount: 0, engine: { kind: 'none' } }), { status: 200 });
                        }
                        if (settingsBehavior === 'tts-speed') {
                            return new Response(JSON.stringify({
                                available: true,
                                libraryCount: 1,
                                turns: 12,
                                autoVariety: true,
                                engine: { kind: 'openai-tts', model: 'kokoro', voices: ['af_heart'], supportsBlend: true },
                                narrator: { activePreset: 'classic-literary', isCustom: true, recipe: { ttsVoice: 'af_heart', speed: 1.15 } },
                                playerVoice: { mode: 'inherit', source: 'story', hasDefault: true, hasStoryOverride: true, recipe: { source: 'upload' } },
                            }), { status: 200 });
                        }
                        if (settingsBehavior === 'mlx-long-dir') {
                            return new Response(JSON.stringify({
                                available: true,
                                libraryCount: 0,
                                turns: 10,
                                autoVariety: false,
                                engine: { kind: 'mlx', voices: [], supportsBlend: false },
                                narrator: { activePreset: 'classic-literary', isCustom: true, recipe: { directions: 'Warm gravelly harbor narrator voice with slow measured cadence and gentle coastal lilt' } },
                                playerVoice: { mode: 'off', source: 'off', hasDefault: false, hasStoryOverride: false, recipe: { accent: 'british', age: 'adult', register: 'warm', tone: 'calm' } },
                            }), { status: 200 });
                        }
                    }
                    return new Response(JSON.stringify({ ok: true }), { status: 200 });
                },
                uploadVoiceRaw: async (payload, sig) => uploadBehavior(payload, sig),
                acquireWakeLock: () => {},
                releaseWakeLock: () => {},
            },
            toast: (m, k) => voiceToasts.push({ m, k }),
            openModal: openModalHarness,
            confirmDialog: async () => confirmResult,
            flush: async () => {},
            persistBook: async () => {},
        });

        // 1. voice-studio-ui.js loadFailed & Retry guard
        const host = makeHtmlContainer('div');
        voices.mountSettings(host);
        await new Promise(r => setTimeout(r, 20));
        assert.match(host.children[0].children[1].innerHTML, /Unavailable/);
        assert.match(host.children[0].children[1].innerHTML, /Could not load Read Aloud settings right now/);
        const retryBtn = host.children[0].children[1].querySelector('#btnVsRetrySettings');
        assert.ok(retryBtn, 'loadFailed state must render Retry button');

        // 2. Empty / !available render guard (admin with libraryCount: 2 -> My Voices button + /help link)
        settingsBehavior = 'empty-admin';
        await retryBtn.click();
        await new Promise(r => setTimeout(r, 20));
        const inner = host.children[0].children[1];
        assert.match(inner.innerHTML, /Not set up/);
        assert.match(inner.innerHTML, /\/help\?step=voices#setup/);
        assert.match(inner.innerHTML, /My Voices \(2\)/);

        // Non-admin member sees member guidance without admin setup link
        store.state.account = { isAdmin: false, handle: 'guest' };
        settingsBehavior = 'empty-member';
        voices.mountSettings(host);
        await new Promise(r => setTimeout(r, 20));
        const innerMember = host.children[0].children[1];
        assert.match(innerMember.innerHTML, /Ask the host to finish setup/);
        assert.equal(innerMember.innerHTML.includes('/help?step=voices#setup'), false);
        assert.equal(innerMember.innerHTML.includes('btnVsMyVoices'), false);
        store.state.account = { isAdmin: true, handle: 'admin' };

        // 3. summarizeRecipe all 4 branches (ttsVoice + speed, source: 'upload', long directions >68 chars, trait join) + controls
        settingsBehavior = 'tts-speed';
        voices.mountSettings(host);
        await new Promise(r => setTimeout(r, 20));
        const innerTts = host.children[0].children[1];
        assert.match(innerTts.innerHTML, /1\.15\u00d7/, 'summarizeRecipe must include non-1.0 speed');
        assert.match(innerTts.innerHTML, /Uploaded custom clip/, 'summarizeRecipe must format upload source');
        assert.match(innerTts.innerHTML, /Story override/);

        // Click mode chip, reset narrator, reset player story override, toggle player off
        await innerTts.querySelector('[data-va-mode="dialogue"]').click();
        assert.equal(voices.autoMode(), 'dialogue');
        await innerTts.querySelector('#btnPlayerResetStory').click();
        await new Promise(r => setTimeout(r, 15));
        assert.ok(voiceRequests.some(r => r.action === 'detach' && r.target?.kind === 'player'));

        settingsBehavior = 'mlx-long-dir';
        voices.mountSettings(host);
        await new Promise(r => setTimeout(r, 20));
        const innerMlx = host.children[0].children[1];
        assert.match(innerMlx.innerHTML, /MLX \u00b7 Qwen3-TTS/);
        assert.match(innerMlx.innerHTML, /Warm gravelly harbor narrator voice.*\u2026/, 'summarizeRecipe must truncate directions > 68 chars with ellipsis');
        assert.match(innerMlx.innerHTML, /british \u00b7 adult \u00b7 warm \u00b7 calm/, 'summarizeRecipe must join accent/age/register/tone traits');
        assert.match(innerMlx.innerHTML, /Off \(Silent protagonist\)/);

        // Toggle Silent MC, switch custom narrator preset (confirm -> detach -> settings), silence turns, autoVariety & reset custom narrator
        await innerMlx.querySelector('#btnPlayerToggleOff').click();
        await new Promise(r => setTimeout(r, 15));
        assert.ok(voiceRequests.some(r => r.action === 'settings' && r.playerMode === 'inherit'));
        const turnsInp = host.children[0].children[1].querySelector('#vsSilenceTurns');
        turnsInp.value = '15';
        await turnsInp.emit('change');
        const autoVarChk = host.children[0].children[1].querySelector('#vsAutoVariety');
        autoVarChk.checked = true;
        await autoVarChk.emit('change');
        await new Promise(r => setTimeout(r, 15));
        assert.ok(voiceRequests.some(r => r.action === 'settings' && r.turns === 15));
        assert.ok(voiceRequests.some(r => r.action === 'settings' && r.autoVariety === true));
        await host.children[0].children[1].querySelector('[data-narr-preset="classic-literary"]').click();
        await new Promise(r => setTimeout(r, 15));
        assert.ok(voiceRequests.some(r => r.action === 'settings' && r.narratorPreset === 'classic-literary'));
        await host.children[0].children[1].querySelector('#btnNarrPlay').click();
        await new Promise(r => setTimeout(r, 15));
        assert.ok(voiceRequests.some(r => r.action === 'listen' && r.target?.kind === 'narrator'));
        await host.children[0].children[1].querySelector('#btnNarrReset').click();
        await new Promise(r => setTimeout(r, 15));
        assert.ok(voiceRequests.some(r => r.action === 'detach' && r.target?.kind === 'narrator'));

        // 4. voiceUploadRequest error mapping (voices.js:103-132) via #btnNarrUpload -> openVoiceUploadModal
        await host.children[0].children[1].querySelector('#btnNarrUpload').click();
        await new Promise(r => setTimeout(r, 25));
        const uploadModal = openedModals.at(-1);
        assert.ok(uploadModal, '#btnNarrUpload must open voice upload modal');

        // Load fake WAV file into #vuFile
        const fileInp = uploadModal.body.querySelector('#vuFile');
        fileInp.files = [{ name: 'clip.wav', type: 'audio/wav', size: 128, arrayBuffer: async () => new ArrayBuffer(128) }];
        await fileInp.emit('change');
        await new Promise(r => setTimeout(r, 20));

        const triggerUpload = async () => {
            const btn = uploadModal.getButtons().find(b => b.primary);
            assert.ok(btn && !btn.disabled, 'Upload & preview button must be enabled once clip is loaded');
            await btn.onClick(uploadModal.close);
        };

        // 4a. Network error -> voice_network
        uploadBehavior = async () => { throw new TypeError('Failed to fetch'); };
        await triggerUpload();
        assert.match(voiceToasts.at(-1).m, /connection dropped while fetching audio/i);

        // 4b. HTTP 401 -> voice_session
        uploadBehavior = async () => new Response(JSON.stringify({}), { status: 401 });
        await triggerUpload();
        assert.match(voiceToasts.at(-1).m, /fresh sign-in/i);

        // 4c. HTTP 403 with server error code + detail -> preserves detail
        uploadBehavior = async () => new Response(JSON.stringify({ error: 'voice_forbidden', detail: 'Try mode forbids uploads' }), { status: 403 });
        await triggerUpload();
        assert.equal(voiceToasts.at(-1).m, 'Try mode forbids uploads');

        // 4d. HTTP 400 with server detail -> preserves detail
        uploadBehavior = async () => new Response(JSON.stringify({ error: 'voice_upload_duration', detail: 'Clip must be 2 to 15s' }), { status: 400 });
        await triggerUpload();
        assert.equal(voiceToasts.at(-1).m, 'Clip must be 2 to 15s');

        // 4e. HTTP 400 with empty body -> voice_upload_invalid fallback
        uploadBehavior = async () => new Response(JSON.stringify({}), { status: 400 });
        await triggerUpload();
        assert.match(voiceToasts.at(-1).m, /valid WAV file under 1 MiB/i);

        // 4f. HTTP 429 -> voice_rate_limit
        uploadBehavior = async () => new Response(JSON.stringify({ error: 'voice_rate_limit' }), { status: 429 });
        await triggerUpload();
        assert.match(voiceToasts.at(-1).m, /Too many voice uploads/i);

        // 4g. HTTP 200 -> succeeds and hands off to Voice Studio modal with staged clip
        uploadBehavior = async (payload) => {
            assert.equal(payload.avatar, 'Guide.png');
            assert.equal(payload.file, 'Harbour');
            assert.equal(payload.integrity, 'int-vu-1');
            return new Response(JSON.stringify({ ok: true, ticket: 'tk-up-ok', wav: '', recipe: { source: 'upload' }, transcript: 'Lantern light.' }), { status: 200 });
        };
        const modalCountBeforeOk = openedModals.length;
        await triggerUpload();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(uploadModal.isClosed(), true);
        assert.ok(openedModals.length > modalCountBeforeOk, 'successful upload must hand off to Voice Studio modal');
        openedModals.at(-1).close();

        // 5. voice-studio-modal.js: runGenerate (OpenAI 3-speed spread + MLX two-phase), keepSelected + normLibName sanitization & deduplication
        const studioCalls = [];
        const studioToasts = [];
        const fakeAudio = {
            start: () => new AbortController().signal,
            stop() {},
            isPlaying: () => false,
            isCurrentSignal: () => true,
            unlockGesture() {},
            play: async () => {},
        };
        let libItems = [
            { id: 'lib-1', name: 'Harbor Voice', recipe: { ttsVoice: 'af_heart' } },
            { id: 'lib-2', name: 'Harbor Voice (2)', recipe: { accent: 'british', age: 'adult', register: 'warm', tone: 'calm' } },
        ];
        const voiceCallMock = async (req) => {
            studioCalls.push(req);
            if (req.action === 'preview') {
                return { ticket: `tk-${studioCalls.length}`, wav: '', recipe: { ttsVoice: req.ttsVoice || '', speed: req.speed || 1 }, transcript: 'Hi.' };
            }
            if (req.action === 'revoice') {
                return { ticket: `rv-${studioCalls.length}`, wav: '', recipe: { directions: 'blended' }, transcript: 'Hi.' };
            }
            if (req.action === 'library-list') {
                return { items: structuredClone(libItems), maxItems: 24 };
            }
            if (req.action === 'library-rename') {
                const targetItem = libItems.find(x => x.id === req.libraryId);
                if (targetItem) targetItem.name = req.name;
                return { ok: true };
            }
            if (req.action === 'library-delete') {
                libItems = libItems.filter(x => x.id !== req.libraryId);
                return { ok: true };
            }
            if (req.action === 'attach' && req.alsoSaveLibrary?.name) {
                const base = req.alsoSaveLibrary.name;
                const taken = new Set(libItems.map(x => x.name.toLowerCase()));
                let assigned = base;
                if (taken.has(assigned.toLowerCase())) {
                    for (let n = 2; n < 100; n++) {
                        const cand = `${base} (${n})`;
                        if (!taken.has(cand.toLowerCase())) { assigned = cand; break; }
                    }
                }
                return { ok: true, libraryItem: { id: `lib-saved-${studioCalls.length}`, name: assigned } };
            }
            return { ok: true };
        };

        // 5a. OpenAI-TTS 3-speed generation + alsoSaveLibrary name sanitization (server deduplicates atomically)
        let savedMeta = null;
        openVoiceStudioModal({
            openModal: openModalHarness,
            audio: fakeAudio,
            voiceCall: voiceCallMock,
            uploadVoiceCall: async () => ({}),
            toast: (m, k) => studioToasts.push({ m, k }),
            target: { kind: 'narrator', scope: 'story' },
            title: 'Tune voice \u2014 Narrator',
            engine: { kind: 'openai-tts', voices: ['af_heart', 'am_adam'], supportsBlend: true, defaultVoice: 'af_heart' },
            existingAttached: true,
            onSaved: (info) => { savedMeta = info; },
        });
        const vsModal = openedModals.at(-1);
        await vsModal.body.querySelector('[data-vs-count="3"]').click();
        await vsModal.getButtons().find(b => b.primary).onClick(vsModal.close);
        await new Promise(r => setTimeout(r, 25));

        const previewSpeeds = studioCalls.filter(c => c.action === 'preview').map(c => c.speed);
        assert.deepEqual(previewSpeeds, [1, 0.94, 1.06], 'OpenAI 3-take mode must generate base, -0.06, +0.06 speeds');
        assert.match(vsModal.body.innerHTML, /A - 1\.00x/);

        // Enable "Also save to My Voices", test empty name guard, then test control-char sanitization + server deduplication
        const alsoChk = vsModal.body.querySelector('#vsAlsoLib');
        alsoChk.checked = true;
        await alsoChk.emit('change');
        const nameInp = vsModal.body.querySelector('#vsLibName');
        nameInp.value = '   ';
        await nameInp.emit('input');
        await vsModal.getButtons().find(b => b.primary).onClick(vsModal.close);
        assert.match(studioToasts.at(-1).m, /Give this voice a name for My Voices/);

        // Control chars + tabs + extra spaces collapse to "Harbor Voice"; server deduplicates to "Harbor Voice (3)" with 0 pre-save library-list calls
        nameInp.value = ' \x00Harbor\t\n   Voice\x7f ';
        await nameInp.emit('input');
        vsModal.getButtons().find(b => b.primary).onClick(vsModal.close);
        await new Promise(r => setTimeout(r, 25));
        assert.equal(studioCalls.filter(c => c.action === 'library-list').length, 0, 'save to My Voices must not call pre-save library-list');
        const attachReq = studioCalls.find(c => c.action === 'attach');
        assert.ok(attachReq, 'keepSelected must send attach request');
        assert.equal(attachReq.alsoSaveLibrary?.name, 'Harbor Voice');
        assert.equal(attachReq.discardTickets.length, 2, 'must discard the 2 unchosen sibling takes');
        assert.equal(studioToasts.at(-1).m, 'Voice saved (My Voices: Harbor Voice (3))');
        assert.equal(savedMeta?.libraryName, 'Harbor Voice (3)');

        // 5b. MLX two-phase blend generation (preview phase:'design' + revoice) & temp card creation + 60-char name cap
        studioCalls.length = 0;
        let createdTempCard = 0;
        openVoiceStudioModal({
            openModal: openModalHarness,
            audio: fakeAudio,
            voiceCall: voiceCallMock,
            uploadVoiceCall: async () => ({}),
            toast: (m, k) => studioToasts.push({ m, k }),
            target: { kind: 'temp', id: 'tmp-1' },
            title: 'Tune voice \u2014 Pip',
            engine: { kind: 'mlx', voices: [], supportsBlend: false },
            blendSources: [{ id: 'src-1', label: 'Narrator', ref: { kind: 'narrator' } }],
            initialMode: 'blend',
            onCreateCardForTemp: async () => { createdTempCard++; return { book: 'Chat Book', uid: 9, name: 'Pip' }; },
        });
        const mlxModal = openedModals.at(-1);
        mlxModal.getButtons().find(b => b.primary).onClick(mlxModal.close);
        await new Promise(r => setTimeout(r, 25));
        assert.equal(studioCalls.some(c => c.action === 'preview' && c.phase === 'design'), true);
        assert.equal(studioCalls.some(c => c.action === 'revoice' && c.prosodySource === 'anchor'), true);

        const mlxAlso = mlxModal.body.querySelector('#vsAlsoLib');
        mlxAlso.checked = true;
        await mlxAlso.emit('change');
        const mlxName = mlxModal.body.querySelector('#vsLibName');
        mlxName.value = '\x01' + 'LongVoiceName'.repeat(10);
        await mlxName.emit('input');
        mlxModal.getButtons().find(b => b.primary).onClick(mlxModal.close);
        await new Promise(r => setTimeout(r, 25));
        assert.equal(createdTempCard, 1);
        const mlxAttach = studioCalls.find(c => c.action === 'attach');
        assert.equal(mlxAttach.target.kind, 'card');
        assert.equal(mlxAttach.sourceId, 'tmp-1');
        assert.equal(mlxAttach.alsoSaveLibrary.name.length, 60, 'sanitized library name must cap at 60 chars');
        assert.equal(/[\x00-\x1f\x7f]/.test(mlxAttach.alsoSaveLibrary.name), false);

        // 5c. openMyVoicesModal: recipe summaries (ttsVoice + traits), rename sanitization + duplicate/empty guards, delete confirm, apply, and Try read-only
        studioCalls.length = 0;
        let appliedCount = 0;
        openMyVoicesModal({
            openModal: openModalHarness,
            audio: fakeAudio,
            voiceCall: voiceCallMock,
            toast: (m, k) => studioToasts.push({ m, k }),
            target: { kind: 'narrator', scope: 'story' },
            targetLabel: 'Narrator',
            isTry: false,
            onApplied: () => { appliedCount++; },
        });
        await new Promise(r => setTimeout(r, 20));
        const libModal = openedModals.at(-1);
        assert.match(libModal.body.innerHTML, /Heart/);
        assert.match(libModal.body.innerHTML, /british \u00b7 adult \u00b7 warm \u00b7 calm/);

        // Play button calls library-listen
        await libModal.body.querySelector('[data-lib-play="lib-1"]').click();
        assert.ok(studioCalls.some(c => c.action === 'library-listen' && c.libraryId === 'lib-1'));

        // Rename empty guard, duplicate case-insensitive guard, and control-char/60-char sanitization
        await libModal.body.querySelector('[data-lib-rename="lib-1"]').click();
        let renInp = libModal.body.querySelector('[data-lib-rename-input="lib-1"]');
        renInp.value = '  \x00\t  ';
        await renInp.emit('input');
        await libModal.body.querySelector('[data-lib-rename-save="lib-1"]').click();
        assert.match(studioToasts.at(-1).m, /Give this voice a name/);

        renInp = libModal.body.querySelector('[data-lib-rename-input="lib-1"]');
        renInp.value = '  harbor   voice (2) ';
        await renInp.emit('input');
        await libModal.body.querySelector('[data-lib-rename-save="lib-1"]').click();
        assert.match(studioToasts.at(-1).m, /already exists/i);

        renInp = libModal.body.querySelector('[data-lib-rename-input="lib-1"]');
        renInp.value = ' \x07Captains\n\t  Voice  ' + 'Z'.repeat(80);
        await renInp.emit('input');
        await renInp.emit('keydown', { key: 'Enter' });
        await new Promise(r => setTimeout(r, 20));
        const renCall = studioCalls.find(c => c.action === 'library-rename');
        assert.ok(renCall, 'Enter on rename input must commit sanitized rename');
        assert.equal(renCall.name.length, 60);
        assert.ok(renCall.name.startsWith('Captains Voice Z'));
        assert.equal(/[\x00-\x1f\x7f]/.test(renCall.name), false);

        // Delete confirm flow
        await libModal.body.querySelector('[data-lib-del="lib-2"]').click();
        await libModal.body.querySelector('[data-lib-del-cancel="1"]').click();
        assert.equal(studioCalls.some(c => c.action === 'library-delete'), false);
        await libModal.body.querySelector('[data-lib-del="lib-2"]').click();
        await libModal.body.querySelector('[data-lib-del-confirm="lib-2"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.ok(studioCalls.some(c => c.action === 'library-delete' && c.libraryId === 'lib-2'));

        // Apply voice
        await libModal.body.querySelector('[data-lib-apply="lib-1"]').click();
        await new Promise(r => setTimeout(r, 15));
        assert.ok(studioCalls.some(c => c.action === 'library-load' && c.libraryId === 'lib-1'));
        assert.equal(appliedCount, 1);
        assert.equal(libModal.isClosed(), true);

        // Try mode My Voices hides rename/delete and shows empty state when items=[]
        libItems = [];
        openMyVoicesModal({
            openModal: openModalHarness,
            audio: fakeAudio,
            voiceCall: voiceCallMock,
            toast: (m, k) => studioToasts.push({ m, k }),
            isTry: true,
        });
        await new Promise(r => setTimeout(r, 20));
        const tryLibModal = openedModals.at(-1);
        assert.match(tryLibModal.body.innerHTML, /Read-only in a Try/);
        assert.match(tryLibModal.body.innerHTML, /No saved voices yet/);
        tryLibModal.close();
    });
});

test('B-VOICE-1: voiceRequest preserves server 403 error code and detail while mapping session/CSRF 403 and 401 to voice_session', async () => {
    const { createVoicesController } = await import('../web/js/voices.js');
    const audioEnv = installFakeAudioEnv({ initialState: 'running', autoEndMs: 10, withAudioSession: false });
    const fakeDoc = {
        hidden: false,
        createElement: (tag) => makeHtmlContainer(tag),
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        getElementById: () => null,
    };
    const fakeWin = {
        AudioContext: globalThis.window.AudioContext,
        addEventListener() {},
        removeEventListener() {},
    };

    try {
        await withMockGlobals({ document: fakeDoc, window: fakeWin }, async () => {
            const store = createStore({ storage: null });
            store.beginSession({
                avatar: 'Guide.png',
                file: 'Harbour',
                lines: [
                    { chat_metadata: { integrity: 'int-bv1-1', depart: { title: 'Harbour' } } },
                    { is_user: false, mes: 'The quay lantern hums softly.' },
                ],
            });

            let responseFactory = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
            const toasts = [];
            const reported = [];
            const voices = createVoicesController({
                store,
                api: {
                    voicesRaw: async (payload, signal) => responseFactory(payload, signal),
                    uploadVoiceRaw: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
                    acquireWakeLock: () => {},
                    releaseWakeLock: () => {},
                },
                toast: (m, k) => toasts.push({ m, k }),
                openModal: () => true,
                confirmDialog: async () => true,
                flush: async () => {},
                persistBook: async () => {},
                reportEvent: (_kind, code) => reported.push(code),
            });

            // 1. 403 with { error: 'voice_forbidden', detail } preserves both reason/serverCode and detail message
            responseFactory = async () => new Response(
                JSON.stringify({ error: 'voice_forbidden', detail: 'Exit Try to save voices to My Voices.' }),
                { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
            await assert.rejects(
                () => voices.auditionArchetype('elf', { id: 's1' }),
                (err) => err?.reason === 'voice_forbidden'
                    && err?.status === 403
                    && err?.serverCode === 'voice_forbidden'
                    && err?.message === 'Exit Try to save voices to My Voices.',
                '403 voice_forbidden with detail must preserve code and detail',
            );

            // 2. 403 with { error: 'voice_forbidden' } and no detail preserves voice_forbidden fallback message
            responseFactory = async () => new Response(
                JSON.stringify({ error: 'voice_forbidden' }),
                { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
            await assert.rejects(
                () => voices.auditionArchetype('elf', { id: 's1' }),
                (err) => err?.reason === 'voice_forbidden'
                    && err?.status === 403
                    && err?.serverCode === 'voice_forbidden'
                    && /during a Try/i.test(err?.message || ''),
                '403 voice_forbidden without detail must use voice_forbidden message',
            );

            // 3. Read Aloud playback receiving 403 voice_forbidden reports voice_forbidden (not voice_session)
            voices.readLast();
            await new Promise(r => setTimeout(r, 25));
            assert.equal(reported.at(-1), 'voice_forbidden', 'readLast must report voice_forbidden on 403 voice_forbidden');
            assert.match(toasts.at(-1)?.m || '', /during a Try/i);

            // 4. Genuine CSRF / non-voice 403 ({ error: 'Forbidden' } or non-JSON) still maps to voice_session
            responseFactory = async () => new Response(
                JSON.stringify({ error: 'Forbidden' }),
                { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
            await assert.rejects(
                () => voices.auditionArchetype('elf', { id: 's1' }),
                (err) => err?.reason === 'voice_session'
                    && err?.status === 403
                    && /fresh sign-in/i.test(err?.message || ''),
                'CSRF 403 without voice_forbidden must map to voice_session',
            );

            responseFactory = async () => new Response('Forbidden', { status: 403 });
            await assert.rejects(
                () => voices.auditionArchetype('elf', { id: 's1' }),
                (err) => err?.reason === 'voice_session'
                    && err?.status === 403
                    && /fresh sign-in/i.test(err?.message || ''),
                'Plain-text 403 must map to voice_session',
            );

            // 5. HTTP 401 always maps to voice_session
            responseFactory = async () => new Response(
                JSON.stringify({ error: 'voice_forbidden', detail: 'ignored on 401' }),
                { status: 401, headers: { 'Content-Type': 'application/json' } },
            );
            await assert.rejects(
                () => voices.auditionArchetype('elf', { id: 's1' }),
                (err) => err?.reason === 'voice_session'
                    && err?.status === 401
                    && /fresh sign-in/i.test(err?.message || ''),
                'HTTP 401 must always map to voice_session',
            );
        });
    } finally {
        audioEnv.restore();
    }
});

test('B-VOICE-4: Voice Studio My Voices save skips pre-save library-list GET and displays server-assigned deduplicated name', async () => {
    const { openVoiceStudioModal } = await import('../web/js/voice-studio-modal.js');
    const calls = [];
    const toasts = [];
    let savedInfo = null;
    const modals = [];
    const openModalHarness = (cfg) => {
        const body = makeHtmlContainer('div');
        body.innerHTML = cfg.bodyHtml || '';
        let closed = false;
        let activeBtns = cfg.buttons || [];
        const modalApi = {
            setButtons(btns) { activeBtns = btns; },
            close() { closed = true; cfg.onClose?.(); },
        };
        cfg.onMount?.(body, modalApi);
        modals.push({ cfg, body, getButtons: () => activeBtns, isClosed: () => closed, close: modalApi.close });
        return true;
    };
    const fakeAudio = {
        start: () => new AbortController().signal,
        stop() {},
        isPlaying: () => false,
        isCurrentSignal: () => true,
        unlockGesture() {},
        play: async () => {},
    };

    openVoiceStudioModal({
        openModal: openModalHarness,
        audio: fakeAudio,
        voiceCall: async (req) => {
            calls.push(req);
            if (req.action === 'library-list') {
                throw new Error('Redundant pre-save library-list GET must not be called');
            }
            if (req.action === 'preview') {
                return { ticket: 'tk-bv4', wav: '', recipe: { ttsVoice: 'af_heart', speed: 1 }, transcript: 'Hello.' };
            }
            if (req.action === 'attach') {
                return {
                    ok: true,
                    libraryItem: { id: 'lib-atomic-3', name: `${req.alsoSaveLibrary?.name} (3)` },
                };
            }
            return { ok: true };
        },
        uploadVoiceCall: async () => ({}),
        toast: (m, k) => toasts.push({ m, k }),
        target: { kind: 'narrator', scope: 'story' },
        title: 'Tune voice - Narrator',
        engine: { kind: 'openai-tts', voices: ['af_heart'], supportsBlend: false, defaultVoice: 'af_heart' },
        onSaved: (info) => { savedInfo = info; },
    });

    const m = modals.at(-1);
    await m.getButtons().find(b => b.primary).onClick(m.close);
    await new Promise(r => setTimeout(r, 20));

    const alsoChk = m.body.querySelector('#vsAlsoLib');
    alsoChk.checked = true;
    await alsoChk.emit('change');
    const nameInp = m.body.querySelector('#vsLibName');
    nameInp.value = '  Harbor\tVoice  ';
    await nameInp.emit('input');

    await m.getButtons().find(b => b.primary).onClick(m.close);
    await new Promise(r => setTimeout(r, 20));

    assert.equal(calls.filter(c => c.action === 'library-list').length, 0, 'ZERO library-list calls may occur before saving');
    const attachReq = calls.find(c => c.action === 'attach');
    assert.ok(attachReq, 'attach request must be sent');
    assert.equal(attachReq.alsoSaveLibrary?.name, 'Harbor Voice', 'client must send sanitized name without pre-save client deduplication');
    assert.ok(toasts.some(t => t.k === 'ok' && t.m.includes('Harbor Voice (3)')), `toast must display server-deduplicated name, got: ${JSON.stringify(toasts)}`);
    assert.equal(savedInfo?.libraryName, 'Harbor Voice (3)', 'onSaved must receive server-deduplicated libraryName');

    // Saving without My Voices keeps plain 'Voice saved' toast and omits libraryName
    toasts.length = 0;
    savedInfo = null;
    openVoiceStudioModal({
        openModal: openModalHarness,
        audio: fakeAudio,
        voiceCall: async (req) => {
            if (req.action === 'preview') return { ticket: 'tk-bv4-plain', wav: '', recipe: { ttsVoice: 'af_heart', speed: 1 }, transcript: 'Hi.' };
            return { ok: true };
        },
        uploadVoiceCall: async () => ({}),
        toast: (m, k) => toasts.push({ m, k }),
        target: { kind: 'narrator', scope: 'story' },
        title: 'Tune voice - Narrator',
        engine: { kind: 'openai-tts', voices: ['af_heart'], supportsBlend: false, defaultVoice: 'af_heart' },
        onSaved: (info) => { savedInfo = info; },
    });
    const mPlain = modals.at(-1);
    await mPlain.getButtons().find(b => b.primary).onClick(mPlain.close);
    await new Promise(r => setTimeout(r, 20));
    await mPlain.getButtons().find(b => b.primary).onClick(mPlain.close);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(toasts.at(-1)?.m, 'Voice saved');
    assert.equal(savedInfo?.libraryName, undefined);
});

test('no-store portrait redraw guards: scene-drawer, tools, and portrait-studio preserve <img> node identity and scrub on close/discard', async () => {
    const { createSceneDrawer } = await import('../web/js/scene-drawer.js');
    const { createTools } = await import('../web/js/tools.js');
    const { openPortraitStudio, mountExpressionBox, renderExpressionBox, expressionSheetModel } = await import('../web/js/portrait-studio.js');
    const { STANDARD_EXPRESSION_PRESETS } = await import('../shared/lib/pictures.js');

    // Minimal recursive tree DOM parser so querySelector/querySelectorAll return real child nodes
    // that keep JS object identity until a container's innerHTML is overwritten.
    const decodeHtml = (s) => String(s || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    const toCamel = (s) => s.replace(/-([a-z0-9])/gi, (_, c) => c.toUpperCase());
    const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source']);

    function makeTreeNode(tag = 'div', attrs = new Map()) {
        const listeners = new Map();
        const classes = new Set(String(attrs.get('class') || '').split(/\s+/).filter(Boolean));
        const dataset = {};
        for (const [k, v] of attrs) {
            if (k.startsWith('data-')) dataset[toCamel(k.slice(5))] = v;
        }
        let _html = '';
        const node = {
            tagName: String(tag || 'div').toUpperCase(),
            id: attrs.get('id') || '',
            type: attrs.get('type') || '',
            value: attrs.get('value') || '',
            checked: attrs.has('checked'),
            disabled: attrs.has('disabled'),
            hidden: attrs.has('hidden'),
            open: attrs.has('open'),
            isConnected: true,
            parentElement: null,
            children: [],
            style: {},
            dataset,
            textContent: '',
            innerHtmlSets: 0,
            scrubbedCount: 0,
            classList: {
                add: (...cs) => cs.forEach(c => { if (c) classes.add(c); }),
                remove: (...cs) => cs.forEach(c => classes.delete(c)),
                toggle: (c, force) => {
                    const next = force === undefined ? !classes.has(c) : Boolean(force);
                    if (next) classes.add(c);
                    else classes.delete(c);
                    return next;
                },
                contains: (c) => classes.has(c),
            },
            get className() { return [...classes].join(' '); },
            set className(v) {
                classes.clear();
                for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
            },
            get innerHTML() { return _html; },
            set innerHTML(v) {
                node.innerHtmlSets++;
                _html = String(v ?? '');
                node.children = [];
                const stack = [node];
                const re = /<\/([a-z][a-z0-9-]*)\s*>|<([a-z][a-z0-9-]*)(\s[^>]*?)?(\/?)>/gi;
                let lastIdx = 0;
                let m;
                while ((m = re.exec(_html)) !== null) {
                    const text = _html.slice(lastIdx, m.index);
                    if (text && stack.length) stack[stack.length - 1].textContent += decodeHtml(text);
                    lastIdx = re.lastIndex;
                    if (m[1]) {
                        const closeTag = m[1].toUpperCase();
                        for (let i = stack.length - 1; i >= 1; i--) {
                            if (stack[i].tagName === closeTag) { stack.length = i; break; }
                        }
                        continue;
                    }
                    const tName = m[2].toLowerCase();
                    const attrMap = new Map();
                    const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
                    let am;
                    while ((am = attrRe.exec(m[3] || '')) !== null) {
                        attrMap.set(am[1].toLowerCase(), decodeHtml(am[2] ?? am[3] ?? am[4] ?? ''));
                    }
                    const child = makeTreeNode(tName, attrMap);
                    child.parentElement = stack[stack.length - 1];
                    stack[stack.length - 1].children.push(child);
                    if (!m[4] && !VOID_TAGS.has(tName)) stack.push(child);
                }
                const tail = _html.slice(lastIdx);
                if (tail && stack.length) stack[stack.length - 1].textContent += decodeHtml(tail);
            },
            getAttribute(name) {
                if (name === 'id') return node.id || null;
                if (name === 'class') return node.className || null;
                if (name.startsWith('data-')) {
                    const k = toCamel(name.slice(5));
                    return Object.hasOwn(dataset, k) ? String(dataset[k]) : null;
                }
                return attrs.has(name) ? attrs.get(name) : null;
            },
            setAttribute(name, val) {
                const s = String(val ?? '');
                attrs.set(name, s);
                if (name === 'id') node.id = s;
                else if (name === 'class') node.className = s;
                else if (name === 'disabled') node.disabled = true;
                else if (name === 'hidden') node.hidden = true;
                else if (name.startsWith('data-')) dataset[toCamel(name.slice(5))] = s;
            },
            removeAttribute(name) {
                attrs.delete(name);
                if (name === 'disabled') node.disabled = false;
                else if (name === 'hidden') node.hidden = false;
                else if (name === 'src') node.scrubbedCount++;
            },
            addEventListener(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(fn);
            },
            async emit(ev, extra = {}) {
                const eventObj = { target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...extra };
                for (const fn of [...(listeners.get(ev) || [])]) await fn(eventObj);
            },
            matches(sel) {
                const stripped = sel.replace(/\[[^\]]*\]/g, '');
                const tagM = /^([a-z][a-z0-9-]*)/i.exec(stripped);
                if (tagM && node.tagName !== tagM[1].toUpperCase()) return false;
                for (const idM of stripped.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (node.id !== idM[1]) return false;
                for (const clsM of stripped.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!classes.has(clsM[1])) return false;
                for (const attrM of sel.matchAll(/\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)) {
                    const attrName = attrM[1].toLowerCase();
                    const expected = attrM[2] ?? attrM[3] ?? attrM[4];
                    const actual = node.getAttribute(attrName);
                    if (actual === null) return false;
                    if (expected !== undefined && actual !== expected) return false;
                }
                return true;
            },
            closest(sel) {
                let cur = node;
                while (cur) {
                    if (cur.matches(sel)) return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
            querySelectorAll(sel) {
                const parts = String(sel || '').split(',').map(s => s.trim()).filter(Boolean);
                const matchesChain = (el, chain) => {
                    const toks = chain.split(/\s+/);
                    if (!el.matches(toks.at(-1))) return false;
                    let cur = el.parentElement;
                    for (let i = toks.length - 2; i >= 0; i--) {
                        while (cur && !cur.matches(toks[i])) cur = cur.parentElement;
                        if (!cur) return false;
                        cur = cur.parentElement;
                    }
                    return true;
                };
                const out = [];
                const visit = (cur) => {
                    for (const c of cur.children) {
                        if (parts.some(p => matchesChain(c, p))) out.push(c);
                        visit(c);
                    }
                };
                visit(node);
                return out;
            },
            querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
        };
        return node;
    }

    const hex = (n) => String(n).padStart(32, '0');
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Lanterns',
        book: 'Chat Book Lanterns',
        bookStamp: 'bs-1',
        bookData: {
            entries: {
                0: {
                    uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character', constant: true,
                    content: 'Clockmaker.',
                    depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                    depart_pose_portraits: { ref_smiling: { url: 'user/images/Narrator/mira-smile.jpg' } },
                },
            },
        },
        lines: [
            { chat_metadata: { depart: { title: 'Lanterns', playerName: 'Clara', portraits: { player: { url: 'user/images/Narrator/clara.jpg' } } } } },
            { is_user: false, mes: 'Mira checks the brass lantern.' },
        ],
    });
    const fakePainter = {
        getCardPortrait: (e) => e?.depart_portrait || null,
        getCardPosePortraits: (e) => e?.depart_pose_portraits || {},
        getPlayerPortrait: () => store.getMeta().portraits?.player || null,
        getStagedPoses: () => ({}),
        busyPoseKeys: () => [],
        getExpressionSlots: () => STANDARD_EXPRESSION_PRESETS,
        portraitRefState: () => ({ offline: false, refsEnabled: true, offReason: '' }),
        renderPictureCardsSection: () => {},
    };

    // 1. scene-drawer.js preserves <img> node identity on unchanged render() and resets on close/clearSession
    const sceneSheet = makeTreeNode('aside');
    const sceneBody = makeTreeNode('div');
    const sceneDrawer = createSceneDrawer({
        sheetEl: sceneSheet,
        bodyEl: sceneBody,
        store,
        painter: fakePainter,
    });
    sceneDrawer.open();
    const sceneImg1 = sceneBody.querySelector('img');
    assert.ok(sceneImg1, 'scene-drawer must render portrait <img>');
    assert.equal(sceneBody.innerHtmlSets, 1);
    sceneDrawer.render();
    assert.strictEqual(sceneBody.querySelector('img'), sceneImg1, 'unchanged scene-drawer render must keep exact <img> node');
    assert.equal(sceneBody.innerHtmlSets, 1);
    sceneDrawer.close();
    sceneDrawer.open();
    assert.equal(sceneBody.innerHtmlSets, 2, 'reopening scene-drawer after close must reset lastHtml and redraw');
    const sceneImg2 = sceneBody.querySelector('img');
    sceneDrawer.clearSession();
    assert.equal(sceneImg2.scrubbedCount, 1, 'sceneDrawer.clearSession must scrub img.src');
    assert.equal(sceneBody.innerHTML, '');

    // 2. tools.js preserves <img> node identity on unchanged render() for Cards & Plot tabs, resets on close/clearSession
    const toolsSheet = makeTreeNode('aside');
    const toolsTabs = makeTreeNode('div');
    const toolsBody = makeTreeNode('div');
    const tools = createTools({
        sheetEl: toolsSheet,
        tabsEl: toolsTabs,
        bodyEl: toolsBody,
        store,
        api: {},
        toast: () => {},
        openModal: () => {},
        voices: null,
        painter: fakePainter,
        continuity: { getSuggestedCards: () => [] },
        onSaveMeta: async () => ({}),
        onSaveBook: async () => ({}),
        onSaveSettings: async () => {},
        onRefreshModels: async () => {},
        onSwitchModel: async () => {},
    });
    tools.open('cards');
    const cardImg1 = toolsBody.querySelector('img');
    assert.ok(cardImg1, 'tools Cards tab must render portrait <img>');
    const setsAfterCardsOpen = toolsBody.innerHtmlSets;
    store.state.generating.active = true;
    tools.render({ preserveActiveForm: true });
    store.state.generating.active = false;
    tools.render();
    assert.strictEqual(toolsBody.querySelector('img'), cardImg1, 'unchanged tools Cards render must keep exact <img> node');
    assert.equal(toolsBody.innerHtmlSets, setsAfterCardsOpen);
    // Changing card portrait forces redraw cleanly
    store.state.session.bookData.entries[0].depart_portrait = { url: 'user/images/Narrator/mira-v2.jpg' };
    tools.render({ preserveActiveForm: true });
    assert.equal(toolsBody.innerHtmlSets, setsAfterCardsOpen + 1, 'mutated portrait URL must redraw tools Cards tab');
    assert.equal(toolsBody.querySelector('img').getAttribute('src'), '/user/images/Narrator/mira-v2.jpg');
    // Plot tab preserves player portrait <img> across unchanged renders
    tools.open('plot');
    const plotImg1 = toolsBody.querySelector('#playerPortraitImg');
    assert.ok(plotImg1);
    const setsAfterPlotOpen = toolsBody.innerHtmlSets;
    tools.render({ preserveActiveForm: true });
    assert.strictEqual(toolsBody.querySelector('#playerPortraitImg'), plotImg1, 'unchanged tools Plot render must keep exact player portrait <img>');
    assert.equal(toolsBody.innerHtmlSets, setsAfterPlotOpen);
    tools.close();
    tools.open('plot');
    assert.equal(toolsBody.innerHtmlSets, setsAfterPlotOpen + 1, 'reopening tools after close must redraw');
    const plotImg2 = toolsBody.querySelector('#playerPortraitImg');
    tools.clearSession();
    assert.equal(plotImg2.scrubbedCount, 1, 'tools.clearSession must scrub img.src');

    // 3. portrait-studio.js: expression-tile selection updates in place without scrubbing/re-creating <img>, while discard still scrubs
    const exprRoot = makeTreeNode('div');
    const stagedMap = {
        ref_angry: { url: `api/relay/paint/staged/${hex(11)}.jpg` },
        ref_terrified: { failed: true, message: 'Out of memory' },
    };
    const exprCard = store.state.session.bookData.entries[0];
    const exprModel = expressionSheetModel({
        slots: STANDARD_EXPRESSION_PRESETS,
        posePortraits: exprCard.depart_pose_portraits,
        staged: stagedMap,
    });
    exprRoot.innerHTML = String(renderExpressionBox({ card: exprCard, slots: STANDARD_EXPRESSION_PRESETS, model: exprModel, open: true }));
    const exprState = { cardExprOpen: true, cardExprSel: 'ref_smiling' };
    const discardedExpr = [];
    mountExpressionBox(exprRoot, {
        store,
        painter: {
            getCardPosePortraits: () => exprCard.depart_pose_portraits,
            getStagedPoses: () => stagedMap,
            busyPoseKeys: () => [],
            discardStagedPoses: (_b, _u, keys) => discardedExpr.push(...keys),
            keepStagedPoses: async () => {},
            paintMissingExpressions: async () => {},
            removeCardPortrait: async () => {},
            uploadCardPortrait: async () => {},
        },
        toast: () => {},
        openModal: () => {},
        state: exprState,
        card: exprCard,
        cardUid: 0,
        bookName: '',
        slots: STANDARD_EXPRESSION_PRESETS,
        isTry: false,
        readOnly: false,
        blockedReason: '',
        rerender: () => {},
        openLightbox: () => {},
    });
    const exprSheet = exprRoot.querySelector('[data-expr-sheet]');
    const exprImgsBefore = exprSheet.querySelectorAll('img');
    assert.equal(exprImgsBefore.length, 2, 'smiling + staged angry tiles should render 2 <img> elements');
    const sheetSetsBefore = exprSheet.innerHtmlSets;
    const angryBtn = exprSheet.querySelector('[data-expr-tile="ref_angry"]');
    await exprSheet.emit('click', { target: angryBtn });
    assert.equal(exprState.cardExprSel, 'ref_angry');
    assert.equal(exprSheet.innerHtmlSets, sheetSetsBefore, 'expression tile click must NOT overwrite sheet innerHTML');
    const exprImgsAfter = exprSheet.querySelectorAll('img');
    assert.equal(exprImgsAfter.length, 2);
    assert.strictEqual(exprImgsAfter[0], exprImgsBefore[0], 'expression tile <img>[0] must keep exact node identity');
    assert.strictEqual(exprImgsAfter[1], exprImgsBefore[1], 'expression tile <img>[1] must keep exact node identity');
    assert.equal(exprImgsBefore.every(i => i.scrubbedCount === 0), true, 'selection click must NOT scrub tile <img> src');
    assert.equal(angryBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(angryBtn.querySelector('.dep-contact-tile').classList.contains('is-selected'), true);
    assert.equal(exprSheet.querySelector('[data-expr-tile="ref_smiling"]').getAttribute('aria-pressed'), 'false');
    assert.equal(exprSheet.querySelector('[data-expr-tile="ref_smiling"]').querySelector('.dep-contact-tile').classList.contains('is-selected'), false);
    assert.equal(exprSheet.querySelector('[data-expr-divider]').textContent, 'Angry');
    assert.ok(exprSheet.querySelector('[data-expr-act="keep"]'), 'actions must update to Keep/Discard for staged tile');

    // Selecting failed tile reveals error text in place without touching <img> nodes
    const failedBtn = exprSheet.querySelector('[data-expr-tile="ref_terrified"]');
    await exprSheet.emit('click', { target: failedBtn });
    assert.equal(exprSheet.querySelector('[data-expr-err]').hidden, false);
    assert.equal(exprSheet.querySelector('[data-expr-err]').textContent, 'Out of memory');
    assert.strictEqual(exprSheet.querySelectorAll('img')[0], exprImgsBefore[0]);

    // Discarding staged tile MUST scrub <img> src
    await exprSheet.emit('click', { target: angryBtn });
    const discardExprBtn = exprSheet.querySelector('[data-expr-act="discard"]');
    await exprSheet.emit('click', { target: discardExprBtn });
    assert.deepEqual(discardedExpr, ['ref_angry']);
    assert.equal(exprImgsBefore.every(i => i.scrubbedCount >= 1), true, 'discard on expression sheet must scrub all tile <img> src');

    // 4. portrait-studio.js modal: A/B/C radio clicks update in place without rebuilding strip <img>, while Discard/Close/SessionClear still scrub
    const modalDiscarded = [];
    let sessionClearCb = null;
    const modalPainter = {
        ...fakePainter,
        onSessionClear: (fn) => { sessionClearCb = fn; return () => { sessionClearCb = null; }; },
        discardStaged: (urls) => modalDiscarded.push(...urls),
        paintPortraitVariants: async () => ({
            results: [
                { url: `api/relay/paint/staged/${hex(21)}.jpg`, prompt: 'p', seed: 1 },
                { url: `api/relay/paint/staged/${hex(22)}.jpg`, prompt: 'p', seed: 2 },
                { url: `api/relay/paint/staged/${hex(23)}.jpg`, prompt: 'p', seed: 3 },
            ],
        }),
    };
    let activeButtons = [];
    let closedModal = false;
    const modalBody = makeTreeNode('div');
    const modalFooter = makeTreeNode('div');
    let modalCfg = null;
    openPortraitStudio({
        openModal: (cfg) => {
            modalCfg = cfg;
            const api = {
                footerEl: modalFooter,
                setTitle() {},
                setButtons(btns) { activeButtons = btns; },
                close() { closedModal = true; cfg.onClose?.(); },
            };
            cfg.onMount(modalBody, api);
            return true;
        },
        painter: modalPainter,
        store,
        toast: () => {},
        card: exprCard,
        cardUid: 0,
        bookName: '',
        mode: 'tweak',
    });
    // Compose step: clicking "3 to compare" updates chip in place without recreating compose hero <img>
    const composeHeroBefore = modalBody.querySelector('.dep-cand-hero');
    const composeSetsBefore = modalBody.innerHtmlSets;
    const count3Btn = modalBody.querySelector('[data-ps-count="3"]');
    await modalBody.emit('click', { target: count3Btn });
    assert.equal(modalBody.innerHtmlSets, composeSetsBefore, 'compose count radio click must not rewrite modal innerHTML');
    assert.strictEqual(modalBody.querySelector('.dep-cand-hero'), composeHeroBefore);
    assert.equal(count3Btn.getAttribute('aria-checked'), 'true');

    // Enter pick step with 3 candidates (A, B, C + Original)
    modalBody.querySelector('#psRequest').value = 'warmer grin';
    await modalBody.emit('input', { target: modalBody.querySelector('#psRequest') });
    await activeButtons.find(b => b.primary).onClick();
    await new Promise(r => setTimeout(r, 15));

    const heroBefore = modalBody.querySelector('.dep-cand-hero');
    const stripImgsBefore = modalBody.querySelector('.dep-cand-strip').querySelectorAll('img');
    assert.equal(stripImgsBefore.length, 4, '3 candidates + Original must render 4 strip thumbnails');
    const pickSetsBefore = modalBody.innerHtmlSets;

    // Click candidate B (index 1) -> in-place update, ZERO innerHTML rebuild, ZERO scrub
    const pickB = modalBody.querySelector('[data-ps-pick="1"]');
    await modalBody.emit('click', { target: pickB });
    assert.equal(modalBody.innerHtmlSets, pickSetsBefore, 'candidate radio click must NOT overwrite modal innerHTML');
    const stripImgsAfter = modalBody.querySelector('.dep-cand-strip').querySelectorAll('img');
    for (let i = 0; i < 4; i++) {
        assert.strictEqual(stripImgsAfter[i], stripImgsBefore[i], `strip <img>[${i}] must preserve exact node identity`);
        assert.equal(stripImgsBefore[i].scrubbedCount, 0, `strip <img>[${i}] must NOT be scrubbed on selection click`);
    }
    assert.strictEqual(modalBody.querySelector('.dep-cand-hero'), heroBefore, 'hero <img> must keep node identity');
    assert.equal(heroBefore.getAttribute('src'), `/api/relay/paint/staged/${hex(22)}.jpg`);
    assert.equal(pickB.getAttribute('aria-checked'), 'true');
    assert.equal(pickB.querySelector('.dep-contact-tile').classList.contains('is-selected'), true);
    assert.equal(modalBody.querySelector('[data-ps-pick="0"]').getAttribute('aria-checked'), 'false');
    assert.equal(activeButtons.find(b => b.primary)?.label, 'Keep B');

    // Discard all MUST scrub all <img> nodes (hero + 4 strip thumbnails) and discard all 3 staged URLs
    activeButtons.find(b => b.label === 'Discard all').onClick();
    assert.equal(closedModal, true);
    assert.equal(heroBefore.scrubbedCount >= 1, true, 'Discard all must scrub hero <img> src');
    assert.equal(stripImgsBefore.every(i => i.scrubbedCount >= 1), true, 'Discard all must scrub all strip <img> src');
    assert.equal(modalDiscarded.length, 3);
    assert.ok(modalCfg && sessionClearCb === null, 'onClose must unhook painter.onSessionClear');
});

test('Wave 2 T2-10 (voice-studio-ui & voice-audio): concurrent read-only refreshSettings dedup and manual Read Aloud depth-2 prefetch', async () => {
    const { createVoicesController } = await import('../web/js/voices.js');
    const audioEnv = installFakeAudioEnv({ initialState: 'running', autoEndMs: 25, withAudioSession: false });
    const fakeDoc = {
        hidden: false,
        createElement: (tag) => makeHtmlContainer(tag),
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        getElementById: () => null,
    };
    const fakeWin = {
        AudioContext: globalThis.window.AudioContext,
        addEventListener() {},
        removeEventListener() {},
    };

    try {
        await withMockGlobals({ document: fakeDoc, window: fakeWin }, async () => {
            const store = createStore({ storage: null });
            store.beginSession({
                avatar: 'Guide.png',
                file: 'PrefetchStory',
                lines: [
                    { chat_metadata: { integrity: 'int-t210-1', depart: { title: 'PrefetchStory' } } },
                    { is_user: false, mes: 'First line. Second line. Third line.' },
                ],
            });
            let settingsCalls = 0;
            let releaseSettings = null;
            const spokenParts = [];
            const wavHeader = Buffer.alloc(44);
            wavHeader.write('RIFF', 0);
            wavHeader.writeUInt32LE(36, 4);
            wavHeader.write('WAVEfmt ', 8);
            wavHeader.writeUInt32LE(16, 16);
            wavHeader.writeUInt16LE(1, 20);
            wavHeader.writeUInt16LE(1, 22);
            wavHeader.writeUInt32LE(24000, 24);
            wavHeader.writeUInt32LE(48000, 28);
            wavHeader.writeUInt16LE(2, 32);
            wavHeader.writeUInt16LE(16, 34);
            wavHeader.write('data', 36);
            wavHeader.writeUInt32LE(0, 40);

            const voices = createVoicesController({
                store,
                api: {
                    voicesRaw: async (payload) => {
                        if (payload.action === 'settings') {
                            settingsCalls++;
                            await new Promise((r) => { releaseSettings = r; });
                            return new Response(JSON.stringify({ available: true, turns: 10, narratorPreset: 'classic-literary', playerMode: 'inherit', presets: [] }), {
                                status: 200,
                                headers: { 'Content-Type': 'application/json' },
                            });
                        }
                        if (payload.action === 'plan') {
                            return new Response(JSON.stringify({
                                token: 'tok-t210',
                                count: 3,
                                hasPlayer: false,
                                parts: [
                                    { part: 0, speaker: '', label: 'Narrator', text: 'First line.' },
                                    { part: 1, speaker: '', label: 'Narrator', text: 'Second line.' },
                                    { part: 2, speaker: '', label: 'Narrator', text: 'Third line.' },
                                ],
                            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                        }
                        if (payload.action === 'speak') {
                            spokenParts.push(payload.part);
                            return new Response(JSON.stringify({ wav: wavHeader.toString('base64') }), {
                                status: 200,
                                headers: { 'Content-Type': 'application/json' },
                            });
                        }
                        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    },
                    uploadVoiceRaw: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
                    acquireWakeLock: () => {},
                    releaseWakeLock: () => {},
                },
                toast: () => {},
                openModal: () => true,
                confirmDialog: async () => true,
                flush: async () => {},
                persistBook: async () => {},
                reportEvent: () => {},
            });

            // 1. Concurrent read-only refreshSettings() dedupes to 1 network request
            const slot = makeHtmlContainer('div');
            voices.mountSettings(slot);
            if (slot.children[0]) slot.children[0].isConnected = true;
            const p1 = voices.refreshSettings();
            const p2 = voices.refreshSettings();
            assert.equal(settingsCalls, 1, 'T2-10: concurrent read-only refreshSettings must share 1 in-flight request');
            releaseSettings?.();
            await Promise.all([p1, p2]);

            // 2. Manual Read Aloud prefetches part 1 AND chains part 2 (depth 2) while part 0 is playing
            voices.readPassage(0);
            await new Promise(r => setTimeout(r, 15));
            assert.ok(spokenParts.includes(0) && spokenParts.includes(1) && spokenParts.includes(2), `T2-10: manual Read Aloud must prefetch depth 2 while part 0 plays (saw ${JSON.stringify(spokenParts)})`);
            voices.stop();
        });
    } finally {
        audioEnv.restore();
    }
});

    // Verify Guided + Tweak test ends cleanly (External Importers add-on UI tested in tests/importers_addon_test.mjs)
