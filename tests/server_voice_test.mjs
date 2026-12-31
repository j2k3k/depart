/**
 * Depart Voice Pipeline, Archetypes, Attribution, Playback & Pre-Seeding Tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createDepartServer } from '../server/app.mjs';
import { createMemoryStore } from '../server/relay/memory.mjs';
import { createVoiceRelay } from '../server/relay/voice/index.mjs';
import { voiceFields, newRecipe, restoreRecipe, synthesisRequest } from '../server/relay/voice/design.mjs';
import { createModelSwitch } from '../server/relay/models.mjs';
import { detectModelCapabilities } from '../shared/lib/model-capabilities.js';
import { buildStoryRequest, buildRawRequest } from '../shared/prompt-builder.mjs';
import { presetsForRules, spokenLine } from '../server/relay/voice/presets.mjs';
import { previousConversation } from '../server/relay/voice/apple.mjs';
import { resolveStoryWorldRules, normalizeWorldRules, summarizeWorldRules } from '../shared/lib/world-rules.js';
import { matchArchetypeVoice, resolveArchetypeSpec, normalizeVoiceArchetypes } from '../server/relay/voice/archetypes.mjs';
import { recentArchetypeSpeakers, splitSpeech } from '../server/relay/voice/script.mjs';
import { passage } from '../server/relay/voice/playback.mjs';
import {
    SAMPLE_CAMPAIGN,
    TEST_SPRITE_ARCHETYPES,
    archetypeVoice,
    makePcmWav,
    setupTempStorybook,
    testArchetypeIntroductions,
} from './lib/fixtures.mjs';

test('voice-relay modularized: plan + speak + studio actions + Try never invokes cast/classify/infer', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-voice-mod-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dirs = {
        root: tmp,
        chats: path.join(tmp, 'chats'),
        worlds: path.join(tmp, 'worlds'),
    };
    fs.mkdirSync(path.join(dirs.chats, 'Narrator'), { recursive: true });
    fs.mkdirSync(dirs.worlds, { recursive: true });

    const memory = createMemoryStore();
    const tinyWav = makePcmWav({ frames: 10, fillByte: 0x00 });

    let castCalls = 0;
    let inferCalls = 0;
    let classifyCalls = 0;
    const worker = {
        available: () => true,
        render: async () => Buffer.from(tinyWav),
        pause: () => {},
        close: () => {},
        idleForPreview: () => true,
    };
    const voices = createVoiceRelay({
        memory,
        userKey: () => 'default-user',
        port: 0,
        worker,
        catalog: () => [],
        infer: async () => { inferCalls++; return null; },
        cast: async () => { castCalls++; return null; },
        classify: () => { classifyCalls++; },
    });
    t.after(() => voices.close());

    // Create an isolated RAM Try
    const tryStory = memory.create('default-user', {
        file: 'Depart Try voice-mod',
        avatar: 'Narrator.png',
        book: 'Chat Book Depart Try voice-mod',
        isolated: true,
    });
    const integrity = '11111111-2222-4333-8444-555555555555';
    const tryLines = [
        { chat_metadata: { integrity, book: tryStory.book, depart: { tryId: tryStory.id, isolate: true, forkOf: { temporary: true } } } },
        { is_user: false, is_system: false, mes: 'The lantern flickers. "Hold steady," Clara whispers.' },
    ];
    memory.saveChat('default-user', tryStory, tryLines);
    memory.putBook('default-user', tryStory, tryStory.book, {
        entries: { 0: { uid: 0, comment: 'Clara', depart_type: 'character', key: ['Clara'], content: 'Harbourmaster.' } },
    });

    const req = (body) => ({ user: { directories: dirs }, body: { avatar: 'Narrator.png', file: tryStory.file, tryId: tryStory.id, integrity, ...body } });
    const st = await voices.dispatch(req({ action: 'settings' }));
    assert.equal(st.available, true);
    const standaloneAud = await voices.dispatch({ body: { action: 'audition-archetype', archetypeId: 'elf', subtype: { id: 's1' } } });
    assert.ok(standaloneAud.wav?.length > 0, 'audition-archetype works standalone without an open story');
    const cardInfo = await voices.dispatch(req({ action: 'info', card: { book: tryStory.book, uid: 0, name: 'Clara' } }));
    assert.equal(cardInfo.available, true);

    const planned = await voices.dispatch(req({ action: 'plan', mode: 'full', index: 0, expected: tryLines[1].mes }));
    assert.ok(planned.token && planned.count >= 1);
    assert.equal(Array.isArray(planned.parts) && planned.parts.length, planned.count);
    assert.ok(planned.parts.every(p => typeof p.label === 'string' && typeof p.kind === 'string'));

    const spoken = await voices.dispatch(req({ action: 'speak', token: planned.token, part: 0 }));
    assert.ok(typeof spoken.wav === 'string' && spoken.wav.length > 0);

    const recent = await voices.dispatch(req({ action: 'recent' }));
    assert.equal(recent.cards.length, 1);
    assert.equal(recent.cards[0].name, 'Clara');

    // Privacy invariant: Try MUST NEVER invoke external cast/classify/infer helpers!
    assert.equal(castCalls, 0);
    assert.equal(inferCalls, 0);
    assert.equal(classifyCalls, 0);
});

test('modular voiceArchetypes: subtype routing, VTL recipes, dramatic inheritance, and strict cross-universe isolation', async () => {
    const guildPack = normalizeWorldRules({ ...SAMPLE_CAMPAIGN, enabled: true });
    assert.ok(guildPack?.voiceArchetypes?.enabled, 'Sample pack includes modular voiceArchetypes');
    assert.ok(summarizeWorldRules(guildPack).includes('Archetypes'));

    // 1. Subtype routing (known cast + newly invented procedural characters)
    assert.equal(guildPack.voiceArchetypes.defaultAccent, 'southern English');
    const eldern = matchArchetypeVoice('Eldern', null, [], null, guildPack.voiceArchetypes);
    assert.equal(eldern?.archetype, 'hearth-sprite');
    assert.equal(eldern?.subtype, 'sprite-ancient-bitter');
    assert.equal(eldern?.spec.dramaticPreset, 'Hero');
    assert.equal(eldern?.spec.anchor, 'sprite-old-male');

    const tamsin = matchArchetypeVoice('Tamsin', null, [], null, guildPack.voiceArchetypes);
    assert.equal(tamsin?.subtype, 'sprite-female-northern');
    assert.equal(tamsin?.accent, 'northern English');
    assert.equal(tamsin?.spec.anchor, 'sprite-adult-female');

    const wren = matchArchetypeVoice('Wren', null, [], null, guildPack.voiceArchetypes);
    assert.equal(wren?.subtype, 'sprite-elder-frail-female');
    assert.equal(wren?.spec.anchor, 'sprite-old-female');

    // World default accent applies to unspecified characters, while explicit nationalities win
    assert.equal(voiceFields(null, 'A stern scholar in dark robes.', 'southern English').accent, 'southern English');
    assert.equal(voiceFields({ accent: 'neutral' }, 'A quiet archivist.', 'southern English').accent, 'southern English');
    assert.equal(voiceFields(null, 'A Highland professor from Edinburgh.', 'southern English').accent, 'Scottish');
    assert.equal(voiceFields(null, 'A sharp-tongued Cockney shopkeeper.', 'southern English').accent, 'London');
    assert.equal(voiceFields({ accent: 'Irish' }, 'A cheerful student.', 'southern English').accent, 'Irish');
    assert.equal(voiceFields(null, 'A generic senator from Capitol Hill.', '').accent, 'neutral');
    const britReq = synthesisRequest(newRecipe(voiceFields(null, 'A polite lady.', 'southern English')));
    assert.match(britReq.instruct, /^British English with a clear southern English accent\./);
    assert.equal(britReq.anchorProfile, 'southern-english-f');
    assert.equal(britReq.anchorBlend, 0.15);
    assert.ok(britReq.anchorTranscript.length > 20);

    const scotReq = synthesisRequest(newRecipe(voiceFields(null, 'A gruff Highland gentleman from Edinburgh.', 'southern English')));
    assert.equal(scotReq.anchorProfile, 'scottish-m');
    assert.equal(scotReq.anchorBlend, 0.42);

    const londonReq = synthesisRequest(newRecipe(voiceFields(null, 'A cheeky Cockney bloke.', 'southern English')));
    assert.equal(londonReq.anchorProfile, 'london-m');

    const usReq = synthesisRequest(newRecipe(voiceFields(null, 'An American senator from Texas.', 'southern English')));
    assert.equal(usReq.anchorProfile, undefined, 'American voices stay unanchored pure VoiceDesign');

    const neutralReq = synthesisRequest(newRecipe(voiceFields(null, 'A quiet stranger.', '')));
    assert.equal(neutralReq.anchorProfile, undefined, 'neutral voices in generic stories stay unanchored');

    // Newly invented procedural characters matched from card or narration
    const procBitter = matchArchetypeVoice('Grimble', {
        comment: 'Grimble',
        content: 'An ancient, bitter hearth-sprite who mutters resentfully in the cellar.',
    }, [], null, guildPack.voiceArchetypes);
    assert.equal(procBitter?.subtype, 'sprite-ancient-bitter');

    const procYoung = matchArchetypeVoice('Pip', null, ['A young hearth-sprite named Pip dashes down the hall.'], null, guildPack.voiceArchetypes);
    assert.equal(procYoung?.subtype, 'sprite-young');
    assert.equal(procYoung?.spec.anchor, 'sprite-young-neutral');

    const procAdultA = matchArchetypeVoice('Mipsy', { comment: 'Mipsy', content: 'An eager adult male hearth-sprite.' }, [], null, guildPack.voiceArchetypes);
    const procAdultB = matchArchetypeVoice('Bramblekin', { comment: 'Bramblekin', content: 'A nervous adult male hearth-sprite.' }, [], null, guildPack.voiceArchetypes);
    assert.equal(procAdultA?.subtype, 'sprite-adult');
    assert.equal(procAdultB?.subtype, 'sprite-adult');

    // 2. Version 3 recipe determinism, VTL bounds, and synthesisRequest formatting
    const recA = newRecipe(procAdultA);
    const recB = newRecipe(procAdultB);
    assert.equal(recA.version, 3);
    assert.equal(recA.archetype, 'hearth-sprite');
    assert.equal(recA.subtype, 'sprite-adult');
    assert.ok(recA.vtlShift >= 1.01 && recA.vtlShift <= 1.05);
    assert.notEqual(recA.seed, recB.seed, 'two procedural characters get unique seeds');
    const restored = restoreRecipe(JSON.parse(JSON.stringify(recA)));
    assert.deepEqual(restored, recA);
    assert.throws(() => restoreRecipe({ ...recA, vtlShift: 2.5 }), /Invalid voice archetype/);
    assert.throws(() => restoreRecipe({ ...recA, archetype: '../bad' }), /Invalid voice archetype/);

    const specA = resolveArchetypeSpec(restored, guildPack.voiceArchetypes);
    const reqA = synthesisRequest(restored, specA);
    assert.equal(reqA.anchorProfile, 'sprite-adult-male');
    assert.equal(reqA.vtl_shift, recA.vtlShift);
    assert.ok(reqA.instruct.includes('southern English'));

    // 3. Strict cross-universe isolation: generic story gets ZERO matches; separate universe defines its OWN archetype
    const genericRules = resolveStoryWorldRules({
        meta: { depart: { title: 'Capitol Politics', worldRules: null } },
        cardNames: ['Eldern', 'Tamsin', 'Wren'],
    });
    assert.equal(genericRules.voiceArchetypes.enabled, false);
    assert.equal(matchArchetypeVoice('Eldern', null, [], null, genericRules.voiceArchetypes), null);
    assert.equal(matchArchetypeVoice('Tamsin', { comment: 'Tamsin', content: 'An elderly hearth-sprite.' }, [], null, genericRules.voiceArchetypes), null);
    assert.equal(recentArchetypeSpeakers([
        { chat_metadata: {} },
        { is_user: false, mes: 'A young elf named Pip bows low.' },
    ], 0, genericRules).size, 0);

    const sciFiFantasyPack = normalizeWorldRules({
        enabled: true,
        id: 'custom-star-realm',
        name: 'Star Realm',
        voiceArchetypes: {
            enabled: true,
            archetypes: [{
                id: 'star-elf',
                label: 'Star Elf',
                nounPattern: 'elf\\b',
                thirdPersonSpeech: false,
                known: { lyra: 'adult female' },
                subtypes: [{
                    id: 'star-elf-noble',
                    match: {},
                    accent: 'southern English',
                    age: 'adult',
                    register: 'feminine',
                    pitch: 'mid',
                    texture: 'silky',
                    pace: 'measured',
                    tone: 'solemn',
                    instruct: 'An unhurried, resonant noble voice with crisp British diction.',
                    auditionText: 'The starlight lingers over the silver spire.',
                    vtlShift: [1.0, 1.0],
                }],
            }],
        },
    });
    const lyra = matchArchetypeVoice('Lyra', null, [], null, sciFiFantasyPack.voiceArchetypes);
    assert.equal(lyra?.archetype, 'star-elf');
    assert.equal(lyra?.subtype, 'star-elf-noble');
    assert.equal(lyra?.spec.anchor, undefined);
    assert.equal(matchArchetypeVoice('Eldern', null, [], null, sciFiFantasyPack.voiceArchetypes), null);
    const badNorm = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [{ id: 'ok', nounPattern: '[unclosed', subtypes: [{ id: 's1', vtlShift: [9, 9] }] }],
    });
    assert.equal(badNorm.enabled, false);

    // 4. End-to-end VoiceRelay verification with self-contained temp storybook anchors
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-arch-relay-'));
    const sbDir = setupTempStorybook(tmp, ['sprite-adult-male', 'sprite-old-male', 'sprite-young-neutral']);
    try {
        const chatsDir = path.join(tmp, 'chats', 'Depart Narrator');
        const worldsDir = path.join(tmp, 'worlds');
        fs.mkdirSync(chatsDir, { recursive: true });
        fs.mkdirSync(worldsDir, { recursive: true });

        const makeFakeWav = (fill) => makePcmWav({ frames: 24000, fillByte: fill });

        const bookData = {
            entries: {
                1: { uid: 1, comment: 'Mipsy', depart_type: 'character', key: ['Mipsy'], content: 'An eager adult male hearth-sprite.', disable: false },
                2: { uid: 2, comment: 'Alder', depart_type: 'character', key: ['Alder'], content: 'An elderly gentle hearth-sprite.', disable: false },
            },
        };
        fs.writeFileSync(path.join(worldsDir, 'guild_book.json'), JSON.stringify(bookData));
        const chatFile = path.join(chatsDir, 'GuildArchetype.jsonl');
        const chatLines = [
            { chat_metadata: { integrity: 'int-arch-1', book: 'guild_book', depart: { title: 'Guild Archetype', worldRules: guildPack } } },
            { is_user: false, mes: 'Mipsy says, "The kettle is ready, sir." Alder shouts, "Watch the stairs!"' },
        ];
        fs.writeFileSync(chatFile, chatLines.map(x => JSON.stringify(x)).join('\n') + '\n');

        const workerCalls = [];
        const alderSeedMarker = makeFakeWav(0x33);
        const mipsySeedMarker = makeFakeWav(0x22);
        const fakeWorker = {
            available: () => true,
            idleForPreview: () => true,
            pause() {},
            close() {},
            async render(job) {
                workerCalls.push({
                    hasAudio: !!job.audio,
                    hasIdentity: !!job.identity,
                    identityFill: job.identity?.[44],
                    hasAnchor: !!job.design_anchor,
                    vtlShift: job.vtl_shift,
                    text: job.text,
                    delivery: job.performance?.delivery,
                });
                if (!job.audio) {
                    return /elderly/i.test(job.instruct || '') ? Buffer.from(alderSeedMarker) : Buffer.from(mipsySeedMarker);
                }
                return makeFakeWav(0x55);
            },
        };
        const fakeP1Yell = makeFakeWav(0x77);
        const fakeCatalog = (rules) => rules?.enabled ? [{
            id: 'P1',
            defaultFor: 'Pipkin',
            forPlayer: false,
            seed: 331,
            transcript: 'normal P1',
            read: () => makeFakeWav(0x11),
            styles: {
                yell: {
                    transcript: 'yell P1',
                    seed: 1380,
                    performance: { delivery: 'yell', temperature: 0.79, top_p: 0.96 },
                    read: () => Buffer.from(fakeP1Yell),
                },
            },
        }] : [];

        const memory = createMemoryStore();
        const relay = createVoiceRelay({
            memory,
            userKey: () => 'u1',
            tts: { storybookDir: sbDir },
            worker: fakeWorker,
            catalog: fakeCatalog,
            infer: async () => null,
            cast: async () => null,
        });
        const reqBase = {
            user: { directories: { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir } },
            body: { avatar: 'Depart Narrator.png', file: 'GuildArchetype', tryId: '', integrity: 'int-arch-1', books: [] },
        };
        const plan = await relay.dispatch({ ...reqBase, body: { ...reqBase.body, action: 'plan', mode: 'dialogue', index: 0, expected: chatLines[1].mes } });
        assert.equal(plan.count, 2);
        assert.equal(plan.parts?.[0]?.label, 'Mipsy');
        assert.equal(plan.parts?.[1]?.label, 'Alder');

        await relay.dispatch({ ...reqBase, body: { ...reqBase.body, action: 'speak', token: plan.token, part: 0 } });
        await relay.dispatch({ ...reqBase, body: { ...reqBase.body, action: 'speak', token: plan.token, part: 1 } });

        const seedDesigns = workerCalls.filter(c => !c.hasAudio && c.hasAnchor);
        assert.equal(seedDesigns.length, 2, 'Both Mipsy and Alder used anchor-blended VoiceDesign seed generation');
        const [mipsyDesign, alderDesign] = seedDesigns;
        assert.ok(mipsyDesign.vtlShift >= 1.01 && mipsyDesign.vtlShift <= 1.05);
        assert.ok(alderDesign.vtlShift >= 1.01 && alderDesign.vtlShift <= 1.04);

        const alderYell = workerCalls.find(c => c.hasAudio && c.text === 'Watch the stairs!');
        assert.ok(alderYell?.hasIdentity, 'Alder dramatic yell preserves own voice as identity');
        assert.equal(alderYell.delivery, 'yell');
        assert.equal(alderYell.identityFill, 0x33, 'identity buffer is Alder seed WAV');

        // 5. RAM-only archetype subtype audition (never saves recipe or touches disk!)
        const beforeCount = workerCalls.length;
        const audRes = await relay.dispatch({
            ...reqBase,
            body: {
                ...reqBase.body,
                action: 'audition-archetype',
                archetypeId: 'hearth-sprite',
                subtype: {
                    id: 'test-sub',
                    accent: 'Scottish',
                    age: 'elderly',
                    register: 'masculine',
                    pitch: 'high',
                    texture: 'raspy',
                    pace: 'measured',
                    tone: 'warm',
                    instruct: 'Warm elderly Scottish creature voice.',
                    auditionText: 'Mind the candles, sir.',
                    vtlShift: [1.14, 1.14],
                    anchor: 'sprite-adult-male',
                    anchorBlend: 0.45,
                },
            },
        });
        assert.ok(typeof audRes.wav === 'string' && audRes.wav.length > 20, 'audition-archetype returns WAV base64');
        const audCall = workerCalls[beforeCount];
        assert.equal(audCall.vtlShift, 1.14);
        assert.equal(audCall.hasAnchor, true);
        assert.equal(audCall.text, 'Mind the candles, sir.');

        relay.close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('idle background pre-seeding: warms new procedural archetype seeds while idle, yields immediately on beforeGeneration, and skips Tries', async () => {
    const guildPack = normalizeWorldRules({ ...SAMPLE_CAMPAIGN, enabled: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-preseed-'));
    const sbDir = setupTempStorybook(tmp, ['sprite-young-neutral', 'sprite-old-male', 'sprite-adult-male']);
    try {
        const chatsDir = path.join(tmp, 'chats', 'Depart Narrator');
        const worldsDir = path.join(tmp, 'worlds');
        fs.mkdirSync(chatsDir, { recursive: true });
        fs.mkdirSync(worldsDir, { recursive: true });
        fs.writeFileSync(path.join(worldsDir, 'Chat Book PreseedTest.json'), JSON.stringify({ entries: {} }));

        const chatFile = path.join(chatsDir, 'PreseedTest.jsonl');
        const headerLine = {
            chat_metadata: {
                integrity: 'int-preseed-1',
                book: 'Chat Book PreseedTest',
                depart: { title: 'Preseed Test', worldRules: guildPack },
            },
        };
        const msg0 = {
            name: 'Narrator',
            is_user: false,
            mes: 'A young hearth-sprite named Pip dashes into the corridor with a silver tray.',
            extra: { depart_voice_turn: '11111111-2222-3333-4444-555555555555' },
        };
        fs.writeFileSync(chatFile, [headerLine, msg0].map(l => JSON.stringify(l)).join('\n') + '\n');

        const calls = [];
        let holdNextDesign = false;
        let heldAborted = false;
        const fakeWav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60, 0x22)]);
        const fakeWorker = {
            available: () => true,
            idleForPreview: () => true,
            warmRuntime: () => {},
            interruptWarmup: () => {},
            pause: () => {},
            close: () => {},
            render: async (job, signal) => {
                calls.push({
                    isDesign: !job.audio,
                    hasAudio: !!job.audio,
                    hasAnchor: !!job.design_anchor,
                    vtlShift: job.vtl_shift,
                    text: job.text,
                });
                if (!job.audio && holdNextDesign) {
                    holdNextDesign = false;
                    await new Promise((resolve, reject) => {
                        signal.addEventListener('abort', () => {
                            heldAborted = true;
                            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                        }, { once: true });
                    });
                }
                return Buffer.from(fakeWav);
            },
        };

        const memory = createMemoryStore();
        const relay = createVoiceRelay({
            memory,
            userKey: () => 'u1',
            tts: { storybookDir: sbDir },
            worker: fakeWorker,
            catalog: () => [],
            infer: async () => null,
            cast: async () => null,
            preseedDelayMs: 0,
        });
        const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
        const reqBase = {
            user: { directories: dirs },
            body: { avatar: 'Depart Narrator.png', file: 'PreseedTest', tryId: '', integrity: 'int-preseed-1', books: [] },
        };

        // 1. Open authenticated voice session, then simulate saved passage introducing Pip
        await relay.dispatch({ ...reqBase, body: { ...reqBase.body, action: 'settings' } });
        relay.saved(chatFile, [headerLine, msg0]);
        for (let i = 0; i < 40 && !calls.length; i++) await new Promise(r => setTimeout(r, 15));
        await new Promise(r => setTimeout(r, 25));

        assert.equal(calls.length, 1, 'Pip voice seed should be pre-generated while idle');
        assert.equal(calls[0].isDesign, true);
        assert.equal(calls[0].hasAnchor, true);
        assert.ok(calls[0].vtlShift >= 1.01 && calls[0].vtlShift <= 1.05);

        // 2. On Turn 2 when Pip speaks, speak hits Base immediately with ZERO new VoiceDesign call!
        const msg1 = {
            name: 'Narrator',
            is_user: false,
            mes: '"Pip brought fresh tea, sir!" Pip says eagerly.',
            extra: { depart_voice_turn: '22222222-2222-3333-4444-555555555555' },
        };
        fs.writeFileSync(chatFile, [headerLine, msg0, msg1].map(l => JSON.stringify(l)).join('\n') + '\n');
        const plan = await relay.dispatch({ ...reqBase, body: { ...reqBase.body, action: 'plan', mode: 'dialogue', index: 1, expected: msg1.mes } });
        assert.equal(plan.count, 1);
        await relay.dispatch({ ...reqBase, body: { ...reqBase.body, action: 'speak', token: plan.token, part: 0 } });
        assert.equal(calls.filter(c => c.isDesign).length, 1, 'Pip did NOT re-run VoiceDesign on first spoken line');
        assert.equal(calls.filter(c => c.hasAudio).length, 1, 'Pip jumped directly to Base voice synthesis');

        // 3. beforeGeneration() immediately aborts an in-flight pre-seed so text generation is NEVER delayed
        holdNextDesign = true;
        const msg2 = {
            name: 'Narrator',
            is_user: false,
            mes: 'An ancient hearth-sprite named Grimble shuffles out of the cellar.',
            extra: { depart_voice_turn: '33333333-2222-3333-4444-555555555555' },
        };
        fs.writeFileSync(chatFile, [headerLine, msg0, msg1, msg2].map(l => JSON.stringify(l)).join('\n') + '\n');
        const beforeGrimble = calls.length;
        relay.saved(chatFile, [headerLine, msg0, msg1, msg2]);
        for (let i = 0; i < 40 && calls.length === beforeGrimble; i++) await new Promise(r => setTimeout(r, 10));
        relay.beforeGeneration();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(heldAborted, true, 'beforeGeneration() immediately aborted in-flight background pre-seed');

        // 4. Tries NEVER run idle background pre-seeding
        const tryFile = 'Depart Try 99999999-2222-3333-4444-555555555555';
        const held = memory.create('u1', {
            avatar: 'Depart Narrator.png',
            file: tryFile,
            parent: 'PreseedTest',
            isolated: true,
            book: 'Chat Book Depart Try 99999999-2222-3333-4444-555555555555',
        });
        const tryHeader = {
            chat_metadata: {
                integrity: 'int-try-preseed',
                book: held.book,
                depart: { title: 'Private Try', tryId: held.id, worldRules: guildPack },
            },
        };
        const tryMsg = {
            name: 'Narrator',
            is_user: false,
            mes: 'A young hearth-sprite named Topsy peeks around the archway.',
            extra: { depart_voice_turn: '44444444-2222-3333-4444-555555555555' },
        };
        held.chat = [tryHeader, tryMsg];
        await relay.dispatch({
            user: { directories: dirs },
            body: { avatar: 'Depart Narrator.png', file: tryFile, tryId: held.id, integrity: 'int-try-preseed', books: [], action: 'settings' },
        });
        const callsBeforeTry = calls.length;
        relay.saved(held, held.chat);
        await new Promise(r => setTimeout(r, 40));
        assert.equal(calls.length, callsBeforeTry, 'Tries must NEVER trigger background pre-seeding');

        relay.close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('spokenLine: closes trailing commas, bare splits, and em-dashes for synthesis without altering complete lines or pauseSeed routing', () => {
    const base = { seed: 331, performance: { temperature: 0.7, top_p: 0.96 } };
    const eva = { seed: 817, pauseSeed: 917, performance: { temperature: 0.85, top_p: 0.97 } };

    // Complete lines stay byte-identical
    assert.deepEqual(spokenLine(base, 'It has been a very, very long time.', 1), {
        text: 'It has been a very, very long time.',
        seed: 331,
    });
    assert.deepEqual(spokenLine(base, 'Is that true?', 1), { text: 'Is that true?', seed: 331 });
    assert.deepEqual(spokenLine(base, 'Watch out!', 1), { text: 'Watch out!', seed: 331 });
    assert.deepEqual(spokenLine(base, 'Wait...', 1), { text: 'Wait...', seed: 331 });

    // Dialogue-tag commas, bare splits, closing quotes, and em-dashes close cleanly for Qwen3-TTS
    assert.deepEqual(spokenLine(base, 'It has been a very, very long time,', 1), {
        text: 'It has been a very, very long time.',
        seed: 331,
    });
    assert.deepEqual(spokenLine(base, 'It has been a very very long time', 1), {
        text: 'It has been a very very long time.',
        seed: 331,
    });
    assert.deepEqual(spokenLine(base, 'He whispered, "very very long time"', 1), {
        text: 'He whispered, "very very long time."',
        seed: 331,
    });
    assert.deepEqual(spokenLine(base, 'It has been a very, very long time—', 1), {
        text: 'It has been a very, very long time...',
        seed: 331,
    });
    // Em-dash closing must NOT accidentally trip Eva's ellipsis pauseSeed
    assert.deepEqual(spokenLine(eva, 'Darling, wait—', 1), {
        text: 'Darling, wait...',
        seed: 817,
    });
    assert.deepEqual(spokenLine(eva, 'What... oh, never mind,', 1), {
        text: 'What...? Oh, never mind.',
        seed: 917,
    });
});

test('voice-parser: titled speakers, British single quotes, nested quotes, and math comparisons', () => {
    const s1 = splitSpeech('"Hold still," said Dr. Hale.').filter(s => s.dialogue);
    assert.equal(s1[0]?.speaker, 'Dr. Hale');

    const s2 = splitSpeech('"Come in," called Mr. Vance.').filter(s => s.dialogue);
    assert.equal(s2[0]?.speaker, 'Mr. Vance');

    const s3 = splitSpeech('"Hold still," Dr. Hale said.').filter(s => s.dialogue);
    assert.equal(s3[0]?.speaker, 'Dr. Hale');

    const s4 = splitSpeech('Mrs. Gable whispered, "Be careful."').filter(s => s.dialogue);
    assert.equal(s4[0]?.speaker, 'Mrs. Gable');

    const s5 = splitSpeech('‘Don’t move!’ Elena whispered.').filter(s => s.dialogue);
    assert.deepEqual(s5.map(s => ({ text: s.text, speaker: s.speaker })), [{ text: 'Don’t move!', speaker: 'Elena' }]);

    const s6 = splitSpeech("'Hello', Mira said. 'Goodbye'").filter(s => s.dialogue);
    assert.deepEqual(s6.map(s => s.text), ['Hello', 'Goodbye']);
    assert.equal(s6[0]?.speaker, 'Mira');

    const s7 = splitSpeech("'Wait', Elena whispered.").filter(s => s.dialogue);
    assert.deepEqual(s7.map(s => ({ text: s.text, speaker: s.speaker })), [{ text: 'Wait', speaker: 'Elena' }]);

    const s8 = splitSpeech('Mira says, “He yelled "Run!" and vanished.”').filter(s => s.dialogue);
    assert.deepEqual(s8.map(s => ({ text: s.text, speaker: s.speaker })), [{ text: 'He yelled "Run!" and vanished.', speaker: 'Mira' }]);

    const s9 = splitSpeech('Mira says, "He yelled “Run!” and vanished."').filter(s => s.dialogue);
    assert.deepEqual(s9.map(s => ({ text: s.text, speaker: s.speaker })), [{ text: 'He yelled “Run!” and vanished.', speaker: 'Mira' }]);

    const s10 = splitSpeech('The meter reads x < 5 and y > 2.');
    assert.equal(s10[0]?.text, 'The meter reads x < 5 and y > 2.');
});

test('backend regressions (voice & prompt): archetypes alternation/toggle, malformed voicePerformance, Mistral pre-read, Gemma continue/prefill, Gate Host guard, path containment, case-only rename & Kept-Try sync', async () => {
    // 1. voice-archetypes alternation + preserving archetypes when enabled === false
    const archNorm = normalizeVoiceArchetypes({
        enabled: false,
        archetypes: [{
            id: 'greenskin', label: 'Greenskin', nounPattern: 'goblin|orc',
            subtypes: [{ id: 'gruff', label: 'Gruff', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.9, vtlMax: 1.0 } }],
        }],
    });
    assert.equal(archNorm.enabled, false);
    assert.equal(archNorm.archetypes.length, 1, 'Unchecking enabled must preserve configured archetypes');
    const activeArch = normalizeVoiceArchetypes({ ...archNorm, enabled: true });
    assert.ok(matchArchetypeVoice('Grish', { content: 'Grish is an old orc who guards the gate.' }, [], null, activeArch), 'Alternation nounPattern must match second branch');
    assert.equal(matchArchetypeVoice('A goblin hunter', null, [], null, activeArch), null, 'Alternation must not break ^...$ anchor');

    // 2. Malformed voicePerformance cues never crash presetsForRules / normalizeWorldRules
    const safeRules = normalizeWorldRules({ enabled: true, voicePerformance: { cues: { hero: null, bad: 'x' } } });
    assert.deepEqual(safeRules.voicePerformance.cues, {});
    assert.ok(Array.isArray(presetsForRules([], safeRules)));

    // 3. Gemma 4 continue & custom prefill + ChatML thinkingStyle=none + overflow tailLine + Mistral pre-read
    const gemmaCont = await buildStoryRequest({
        chat: [{ is_user: false, mes: 'The iron gate creaks.' }, { is_user: true, mes: '> You step inside.' }, { is_user: false, mes: 'Cold air hits you.' }],
        generationType: 'continue',
        modelName: 'gemma-4-27b-it',
        maxContext: 8192,
        maxTokens: 256,
        countTokens: async (s) => Math.ceil(String(s || '').length / 4),
    });
    assert.equal(gemmaCont.prompt.startsWith('<|turn>'), true, 'Gemma 4 continue must translate to native <|turn> format');
    assert.ok((gemmaCont.params.stopping_strings || gemmaCont.params.stop || []).includes('<turn|>'));

    const gemmaPrefill = buildRawRequest({ prompt: 'Return JSON', prefill: '{', modelName: 'gemma-4-27b-it' });
    assert.equal(gemmaPrefill.prompt.startsWith('<|turn>'), true);
    assert.equal(gemmaPrefill.prompt.trimEnd().endsWith('{'), true);

    const overflowReq = await buildStoryRequest({
        chat: [{ is_user: false, mes: 'Opening.' }],
        meta: { essentials: 'word '.repeat(5000) },
        modelName: 'gemma-4-27b-it',
        maxContext: 2048,
        maxTokens: 256,
        countTokens: async (s) => Math.ceil(String(s || '').length / 4),
    });
    assert.equal(overflowReq.prompt.startsWith('<|turn>'), true, 'Overflow prompt must still keep tailLine and translate natively');

    // 4. Case-only rename (Kept-Try fork sync + voice metadata migration) & canonical image delete
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-voice-reg1-'));
    const dataRoot = path.join(tmp, 'data');
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });
    const srv = await createDepartServer({ port: 0, dataRoot, modelsDir, kcppPort: 59996, disableTidy: true, log: () => {} });
    const bound = await srv.listen();
    try {
        const base = `http://127.0.0.1:${bound}`;
        const post = async (p, body, hdrs = {}) => {
            const r = await fetch(`${base}${p}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...hdrs },
                body: JSON.stringify(body),
            });
            return { status: r.status, headers: r.headers, data: await r.json().catch(() => ({})) };
        };

        // Case-only rename + Kept-Try fork sync + voice metadata hash migration
        const parentHeader = { chat_metadata: { integrity: 'p1', depart: { title: 'the tavern' } } };
        const parentSave = await post('/api/chats/save', { avatar_url: 'Hero.png', file_name: 'the tavern', chat: [parentHeader, { is_user: false, mes: 'Rain.' }] });
        assert.equal(parentSave.status, 200);
        const keptTryName = 'Depart Try 11111111-2222-4333-8444-555555555555';
        const keptHeader = { chat_metadata: { integrity: 'k1', depart: { title: 'Kept Branch', forkOf: { chat: 'the tavern', at: 0, keptAt: Date.now() } } } };
        const keptPath = path.join(dataRoot, 'default-user', 'chats', 'Hero', `${keptTryName}.jsonl`);
        fs.writeFileSync(keptPath, `${JSON.stringify(keptHeader)}\n${JSON.stringify({ is_user: false, mes: 'Rain.' })}\n`);
        const voiceDir = path.join(dataRoot, 'default-user', 'depart-voices');
        fs.mkdirSync(voiceDir, { recursive: true });
        const oldVoiceKey = crypto.createHash('sha256').update(JSON.stringify(['Hero.png', 'the tavern', 'p1'])).digest('hex');
        const oldVoiceFile = path.join(voiceDir, `${oldVoiceKey}.json`);
        fs.writeFileSync(oldVoiceFile, JSON.stringify({ voices: { narrator: 'N8' } }));

        const ren = await post('/api/chats/rename', { avatar_url: 'Hero.png', original_file: 'the tavern', renamed_file: 'The Tavern' });
        assert.equal(ren.status, 200, 'Case-only rename must succeed on case-insensitive filesystems');
        assert.ok(ren.data.updatedForks?.[keptTryName], 'Parent rename must update Kept-Try forkOf.chat');
        assert.ok(fs.readdirSync(path.join(dataRoot, 'default-user', 'chats', 'Hero')).includes('The Tavern.jsonl'));
        const newVoiceKey = crypto.createHash('sha256').update(JSON.stringify(['Hero.png', 'The Tavern', 'p1'])).digest('hex');
        assert.equal(fs.existsSync(path.join(voiceDir, `${newVoiceKey}.json`)), true, 'Voice metadata must move to new case-sensitive hash');
        assert.equal(fs.existsSync(oldVoiceFile), false, 'Old voice metadata file must be cleaned up');

        // Non-canonical image delete path still respects saved-story & world-book references
        const imgFile = path.join(dataRoot, 'default-user', 'user', 'images', 'Hero', 'depart-20260101-1-42.jpg');
        fs.mkdirSync(path.dirname(imgFile), { recursive: true });
        fs.writeFileSync(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        await post('/api/books/edit', { name: 'PortraitsBook', data: { entries: { 0: { uid: 0, comment: 'Mira', depart_portrait: { url: 'user/images/Hero/depart-20260101-1-42.jpg' } } } } });
        const delImg = await post('/api/images/delete', { path: 'user/images/./Hero/depart-20260101-1-42.jpg' });
        assert.equal(delImg.data.preserved, true, 'Normalized path must detect portrait referenced in world book');
        assert.equal(fs.existsSync(imgFile), true);
    } finally {
        await srv.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('backend regressions (models, Say & Gemma): non-thinking Gemma 4, quoted Say & Do rejection, voice-scene history, and models.mjs stem/.GGUF handling', async () => {
    // 1. Non-thinking Gemma 4 story turn & explicit empty <think> strip
    const gemmaNoThink = detectModelCapabilities({
        modelName: 'Gemma-4-27B-Instruct',
        chatTemplate: '<|turn>user\n{{ msg }}<turn|>\n<|turn>model\n',
    });
    assert.equal(gemmaNoThink.promptFormat, 'gemma4');
    assert.equal(gemmaNoThink.thinkingStyle, 'none');
    const storyBuilt = await buildStoryRequest({
        chat: [{ is_user: false, mes: 'The lantern flickers.' }, { is_user: true, mes: '> You look around.' }],
        capabilities: gemmaNoThink,
        countTokens: async (t) => Math.ceil(String(t || '').length / 4),
    });
    assert.equal(storyBuilt.prompt.includes('<|channel>thought'), false, 'Non-thinking Gemma 4 story turn must not emit <|channel>thought');
    const rawExplicit = buildRawRequest({
        systemPrompt: 'Sys',
        prompt: 'Hi',
        prefill: '<think>\n\n</think>\n\n',
        capabilities: { promptFormat: 'gemma4', thinkingStyle: 'none' },
    });
    assert.equal(rawExplicit.prompt.includes('<|channel>thought'), false);

    // 2. Quoted Say accepted & Do-mode multi-quote action rejected by voice parser
    const quotedSay = { is_user: true, mes: '> You say "He called it "magic" earlier."' };
    assert.equal(passage(quotedSay, 'dialogue', true).length, 1);
    assert.equal(passage(quotedSay, 'dialogue', null).length, 1, 'user Say dialogue succeeds without forPlayer WAV preset');
    assert.throws(() => passage(quotedSay, 'narrator', null), 'narrator-only mode still excludes user Say');
    assert.ok(previousConversation([{}, quotedSay, { is_user: false, mes: 'Silence.' }], 1, null).includes('He called it "magic" earlier.'));
    const doAction = { is_user: true, mes: '> You say "Hold on" and ask "Who\'s there?"' };
    assert.throws(() => passage(doAction, 'full', true), 'Do-mode multi-quote action must be rejected by voice passage()');
    assert.equal(previousConversation([{}, doAction], 1, null), '', 'Do-mode multi-quote action must not be extracted as You: dialogue');

    // 3. voice-scene.mjs recent() scans prior user Say & Do turns cleanly
    const { createSceneHistory } = await import('../server/relay/voice/script.mjs');
    const hist = createSceneHistory();
    const chat = [
        {},
        { is_user: false, mes: '"Watch out," Elena whispered.' },
        { is_user: true, mes: '> You say "Who is there?"' },
        { is_user: false, mes: '"Only me," she replied.' },
    ];
    assert.ok(Array.isArray(hist.recent(chat, 2, 'p1', () => 'k1', () => 'Elena')?.active));
    assert.ok(Array.isArray(hist.recent([{}, chat[1], { is_user: true, mes: '> You open the door.' }, chat[3]], 2, 'p1', () => 'k1', () => 'Elena')?.active));

    // 4. models.mjs resolves stem-prefix collisions (exact/longest match) and uppercase .GGUF + split parts
    const { modelParts } = await import('../server/relay/models.mjs');
    assert.deepEqual(
        modelParts('/models/Qwen3-32B-Q4_K_M-00001-of-00002.GGUF'),
        ['/models/Qwen3-32B-Q4_K_M-00001-of-00002.GGUF', '/models/Qwen3-32B-Q4_K_M-00002-of-00002.GGUF'],
    );
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-models-reg-'));
    try {
        const big = Buffer.alloc(1024 * 1024 + 16, 0x41);
        fs.writeFileSync(path.join(tmp, 'Qwen3-32B.gguf'), big);
        fs.writeFileSync(path.join(tmp, 'Qwen3-32B-Q8_0.gguf'), big);
        fs.writeFileSync(path.join(tmp, 'UPPER-MODEL.GGUF'), big);
        let reportedModel = 'koboldcpp/Qwen3-32B-Q8_0';
        const sw = createModelSwitch({
            modelsDir: tmp,
            adminDir: tmp,
            engine: { modelName: async () => reportedModel, isLoaded: () => true },
        });
        assert.equal((await sw.detectCurrent()).id, 'qwen3-32b-q8-0', 'Exact longer stem must beat prefix stem collision');
        reportedModel = 'koboldcpp/UPPER-MODEL';
        assert.equal((await sw.detectCurrent()).id, 'upper-model', 'Uppercase .GGUF must strip extension case-insensitively');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('archetype voice regressions (compound nouns): sprite/archetype compound-noun & third-party guards, bare-noun alias filter, and default-key descriptive titles', () => {
    const archRules = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [{
            id: 'goblin', label: 'Goblin', nounPattern: 'goblin',
            excludePattern: '\\b(?:human|witch|wizard)\\b',
            subtypes: [{ id: 'gruff', label: 'Gruff', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.9, vtlMax: 1.0 } }],
        }],
    });

    // 1. Compound nouns & third-party introductions in human/witch/wizard cards stay null
    assert.equal(archetypeVoice('Sprite Hunter', { comment: 'Sprite Hunter', key: ['Sprite Hunter', 'Hunter'], content: 'The Sprite Hunter is a tall human ranger who tracks sprites.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Sprite Hunter', { comment: 'Sprite Hunter', key: ['Sprite Hunter', 'Hunter'], content: 'He is a sprite hunter.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Clara Vance', { comment: 'Clara Vance', key: ['Clara'], content: 'A brilliant young witch. Hearth-sprite welfare is a cause close to her heart.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Lord Ashford', { comment: 'Lord Ashford', key: ['Ashford'], content: 'A wealthy wizard. A hearth-sprite named Pipkin serves his manor.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Goblin Slayer', { comment: 'Goblin Slayer', key: ['Goblin Slayer', 'Slayer'], content: 'The Goblin Slayer is a human warrior who hunts goblins.' }, [], null, archRules), null);
    assert.equal(matchArchetypeVoice('Bram', { comment: 'Bram', content: 'Bram is a goblin hunter.' }, [], null, archRules), null);
    assert.equal(matchArchetypeVoice('Rowan Mercer', { comment: 'Rowan Mercer', key: ['Rowan'], content: 'A human curse-breaker. Goblin politics occupy much of his day.' }, [], null, archRules), null);

    // 2. Bare species-noun aliases from defaultTriggers("Sprite Hunter") / ("Goblin Slayer") stay excluded
    assert.equal(archetypeVoice('Sprite Hunter', { comment: 'Sprite Hunter', key: ['Sprite Hunter', 'Sprite'], content: 'A human ranger who believes every sprite is a cunning hearth-sprite.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Goblin Slayer', { comment: 'Goblin Slayer', key: ['Goblin Slayer', 'Goblin'], content: 'A human warrior who hunts the goblin, a cunning goblin.' }, [], null, archRules), null);

    // 3. Descriptive titles cast cleanly even with default editor key: [name] or entry: null
    assert.equal(archetypeVoice('Pip the Hearth-Sprite', { comment: 'Pip the Hearth-Sprite', key: ['Pip the Hearth-Sprite'], content: 'Loyal and quick to bow.' }, [], null, { enabled: true })?.profile, 'sprite-adult-neutral');
    assert.equal(archetypeVoice('Pip (young hearth-sprite)', null, [], null, { enabled: true })?.profile, 'sprite-young-neutral');
    assert.ok(matchArchetypeVoice('Grish the Goblin', { comment: 'Grish the Goblin', key: ['Grish the Goblin'], content: 'Works behind the marble desk.' }, [], null, archRules));
    assert.equal(archetypeVoice('Pipkin', { comment: 'Pipkin', content: 'A loyal hearth-sprite who serves a wizard.' }, [], null, { enabled: true })?.profile, 'sprite-adult-neutral');
});

test('archetype voice regressions (boundaries): voice-archetypes internal pattern length + noun boundaries + hyphen/prep/third-party guards', () => {
    const archRules = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [
            {
                id: 'goblin', label: 'Goblin', nounPattern: 'goblin',
                excludePattern: '\\b(?:human|witch|wizard)\\b',
                subtypes: [{ id: 'gruff', label: 'Gruff', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.9, vtlMax: 1.0 } }],
            },
            {
                id: 'orc', label: 'Orc', nounPattern: '(?:half[ -]?)?orc',
                excludePattern: '\\b(?:human|witch|wizard)\\b',
                subtypes: [{ id: 'deep', label: 'Deep', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.85, vtlMax: 0.95 } }],
            },
        ],
    });

    // 1. Multi-alias Story Card names no longer exceed 400-char safeRegex cap and silently drop forward matcher
    assert.ok(
        matchArchetypeVoice(
            'Grish Ironfang',
            { comment: 'Grish Ironfang', key: ['Grish Ironfang', 'Grish', 'Ironfang', 'Vault Clerk Grish'], content: 'Grish Ironfang is an old goblin banker.' },
            [],
            null,
            archRules,
        ),
        'Multi-alias archetype card must compile forward matcher cleanly',
    );

    // 2. Archetype noun boundaries block plurals, possessives, -like, and substring collisions ("orchid")
    assert.equal(matchArchetypeVoice('Clara Vance', { comment: 'Clara Vance', content: 'Clara Vance is a goblin-like trickster who studies goblins.' }, [], null, archRules), null);
    assert.equal(matchArchetypeVoice('Clara Vance', { comment: 'Clara Vance', content: "Clara Vance holds a goblin's key." }, [], null, archRules), null);
    assert.equal(matchArchetypeVoice('Lina', { comment: 'Lina', content: 'Lina is an orchid florist.' }, [], null, archRules), null);

    // 3. Hyphenated compounds (-hunter/-slayer), prepositional titles ("of the ..."), third-party forward clauses, and hyphenated speaker collisions stay rejected
    assert.equal(archetypeVoice('Marcus', { comment: 'Marcus', content: 'Marcus is a sprite-hunter.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Marcus', { comment: 'Marcus', content: 'Marcus is a goblin-slayer.' }, [], null, archRules), null);
    assert.equal(archetypeVoice('Champion of the Hearth-Sprite', null, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Bram of the Goblin', null, [], null, archRules), null);
    assert.equal(archetypeVoice('Lord Ashford', { comment: 'Lord Ashford', content: 'Lord Ashford, a hearth-sprite named Pipkin serves him.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Lord Ashford', { comment: 'Lord Ashford', content: 'Lord Ashford, a goblin named Grish manages his vault.' }, [], null, archRules), null);
    assert.equal(archetypeVoice('Hearth', null, ['A loyal hearth-sprite bows.'], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Hearth', { comment: 'Hearth', content: 'Hearth is a human doctor who met a hearth-sprite.' }, [], null, { enabled: true }), null);

    // 4. Subsequent legitimate forward match after a compound mention still succeeds
    assert.equal(
        archetypeVoice('Pipkin', { comment: 'Pipkin', content: 'Pipkin fears sprite hunters, yet Pipkin is a gentle hearth-sprite.' }, [], null, { enabled: true })?.profile,
        'sprite-adult-neutral',
    );
    assert.ok(
        matchArchetypeVoice('Grish', { comment: 'Grish', content: 'Grish despises goblin hunters, for Grish is a clever goblin.' }, [], null, archRules),
    );
});

test('voice alignment regressions: reactionMask speaker alignment, long-story speechContext history, and archetypes third-party/case/unicode/reverse/hyphen guards', async () => {
    const { withReactions, splitSpeech, priorStamp, createSceneHistory, LOOKBACK } = await import('../server/relay/voice/script.mjs');
    const { speechContext, passage } = await import('../server/relay/voice/playback.mjs');
    const { archetypeIntroductions } = await import('../server/relay/voice/archetypes.mjs');

    // 1. withReactions record/replay preserves exact span count & speaker alignment for resolved non-explicit speakers
    const textA = 'Elena starts crying. "I can\'t do this," she whispers. "Stay back," Marcus warns.';
    const rawA = splitSpeech(textA);
    rawA.find(s => s.dialogue && s.text.includes("can't")).speaker = 'Elena';
    const maskA = [];
    const plannedA = withReactions(rawA, { record: maskA });
    assert.deepEqual(maskA, [false], 'Adjacent reaction matching resolved speaker must be suppressed');
    const replayedA = passage({ is_user: false, mes: textA }, 'full', maskA);
    assert.equal(replayedA.length, plannedA.length, 'Replayed speakChunk spans must align 1:1 with planned spans');
    assert.equal(replayedA.some(s => s.reaction), false);

    const textB = '"Please don\'t go." Elena bursts into tears. "Stay back," Marcus warns.';
    const rawB = splitSpeech(textB);
    rawB.find(s => s.dialogue && s.text.includes('Please')).speaker = 'Elena';
    const maskB = [];
    const plannedB = withReactions(rawB, { record: maskB });
    const replayedB = passage({ is_user: false, mes: textB }, 'full', maskB);
    assert.equal(replayedB.length, plannedB.length);

    // 2. speechContext decodes 2*LOOKBACK turns so priorStamp & ctx.history.recent() work past message 12
    const lines = [{ chat_metadata: {} }];
    for (let i = 0; i < 16; i++) {
        lines.push({ is_user: false, mes: i === 13 ? '"Wait by the lantern," Elena whispers.' : `Passage ${i}.` });
    }
    const jsonl = lines.map(l => JSON.stringify(l)).join('\n');
    const chat13 = speechContext(jsonl, 13);
    const chat14 = speechContext(jsonl, 14);
    assert.equal(priorStamp(chat13, 13), priorStamp(chat14, 13), 'priorStamp(chat, 13) must match across consecutive speechContext slices past LOOKBACK');
    const hist = createSceneHistory();
    const keyAt13 = i => `${i}:${priorStamp(chat13, i)}`;
    const keyAt14 = i => `${i}:${priorStamp(chat14, i)}`;
    hist.remember(13, keyAt13(13), 'prof', [{ dialogue: true, speaker: 'spk-elena', text: 'Wait by the lantern,', paragraph: 0 }], [{ source: 'explicit' }]);
    const rec = hist.recent(chat14, 14, 'prof', keyAt14, id => (id === 'spk-elena' ? 'Elena' : ''));
    assert.ok(rec.active.includes('Elena'), 'Long saved story past index 12 must retain scene history');
    assert.equal(LOOKBACK, 11);

    // 3. Third-party sentences in card bio (sentence > 0) and depart_context do not miscast human/witch/wizard cards
    const archRules = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [
            {
                id: 'goblin', label: 'Goblin', nounPattern: 'goblin',
                excludePattern: '\\b(?:human|witch|wizard)\\b',
                subtypes: [{ id: 'gruff', label: 'Gruff', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.9, vtlMax: 1.0 } }],
            },
            {
                id: 'automaton', label: 'Automaton', nounPattern: 'automaton',
                excludePattern: '\\b(?:human|detective)\\b',
                subtypes: [{ id: 'brass', label: 'Brass', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.95, vtlMax: 1.05 } }],
            },
            {
                id: 'starborn', label: 'Starborn', nounPattern: 'starborn',
                subtypes: [{ id: 'calm', label: 'Calm', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.98, vtlMax: 1.02 } }],
            },
            {
                id: 'dragon', label: 'Dragon', nounPattern: 'dragon',
                excludePattern: '\\b(?:human|mortal)\\b',
                subtypes: [{ id: 'deep', label: 'Deep', match: {}, voice: { baseVoice: 'S1', vtlMin: 0.85, vtlMax: 0.95 } }],
            },
        ],
    });
    assert.equal(matchArchetypeVoice('Clara Vance', { comment: 'Clara Vance', key: ['Clara Vance', 'Clara'], content: 'Clara Vance is a sharp-witted human scholar.', depart_context: 'An elderly goblin warned her about the curse at the harbor.' }, [], null, archRules), null);
    assert.equal(matchArchetypeVoice('Inspector Reid', { comment: 'Inspector Reid', key: ['Inspector Reid', 'Reid'], content: 'Inspector Reid is a weary human detective. A clockwork automaton guards the evidence room.' }, [], null, archRules), null);
    assert.equal(archetypeVoice('Pipkin', { comment: 'Pipkin', content: 'Small and earnest. Race: hearth-sprite.' }, [], null, { enabled: true })?.profile, 'sprite-adult-neutral');

    // 4. Case-insensitive role matching in named introductions while preserving capitalized speaker requirement
    const archIntros = archetypeIntroductions([
        { dialogue: false, text: "A young Starborn named Kael steps onto the bridge. Old goblin named Grish shuffles out. An old goblin named nobody whispers." },
    ], archRules);
    assert.ok(archIntros.has('Kael') && archIntros.has('Grish') && !archIntros.has('nobody'));
    const spriteIntros = testArchetypeIntroductions([{ dialogue: false, text: 'Old sprite named Pip bows deeply. A sprite named nobody hides.' }]);
    assert.ok(spriteIntros.has('Pip') && !spriteIntros.has('nobody'));

    // 5. Unicode regex validation rejects invalid escapes instead of silently dropping nounRe/excludeRe
    const badEsc = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [
            { id: 'bad-noun', label: 'Bad', nounPattern: 'half\\-orc', subtypes: [{ id: 'd', label: 'D', match: {}, voice: { baseVoice: 'S1' } }] },
            { id: 'bad-excl', label: 'BadEx', nounPattern: 'sprite', excludePattern: 'half\\-sprite|human', subtypes: [{ id: 'd', label: 'D', match: {}, voice: { baseVoice: 'S1' } }] },
        ],
    });
    assert.equal(badEsc.archetypes.length, 0, 'Invalid unicode-mode escapes must fail validation closed');

    // 6. Reverse compound/lowercase-surname guards + hyphenated/non-final compound aliases + hyphenated epithets
    assert.equal(archetypeVoice('Sprite-Hunter', { comment: 'Sprite-Hunter', key: ['Sprite-Hunter', 'Hunter'], content: 'He is a sprite hunter.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Sprite Hunter Bram', { comment: 'Sprite Hunter Bram', key: ['Sprite Hunter Bram', 'Hunter', 'Bram'], content: 'Sprite Hunter Bram is a human ranger.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Clara Hunter', { comment: 'Clara Hunter', key: ['Clara Hunter', 'Clara', 'Hunter'], content: 'Clara Hunter is a human detective investigating a sprite hunter.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Elena Ward', { comment: 'Elena Ward', key: ['Elena Ward', 'Elena', 'Ward'], content: 'Elena Ward is a human mage studying an ancient goblin ward.' }, [], null, archRules), null);
    assert.equal(archetypeVoice('Marcus', { comment: 'Marcus', content: 'Marcus is a sprite-friend. He is human.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Aldric', { comment: 'Aldric', content: 'Aldric is a dragon-touched human paladin.' }, [], null, archRules), null);
    assert.equal(archetypeVoice('Oren', { comment: 'Oren', content: 'Oren is an ancient sprite-king.' }, [], null, { enabled: true })?.profile, 'sprite-old-neutral');
});

test('archetype voice regressions (subtypes & titles): hyphen-title suffix, fail-closed subtype cuePattern, role-prefixed safeNames, transitive called & excludeRe, clean-before-test intros, and cached sameSpeaker reactions', async () => {
    const { withReactions, splitSpeech } = await import('../server/relay/voice/script.mjs');
    const { archetypeIntroductions } = await import('../server/relay/voice/archetypes.mjs');

    const rules = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [
            {
                id: 'goblin', label: 'Goblin', nounPattern: 'goblin',
                excludePattern: '\\b(?:human|witch|wizard|detective)\\b',
                subtypes: [{ id: 'gruff', label: 'Gruff', match: {}, voice: { baseVoice: 'S1' } }],
            },
            {
                id: 'dragon', label: 'Dragon', nounPattern: 'dragon',
                excludePattern: '\\b(?:human|mortal)\\b',
                subtypes: [{ id: 'deep', label: 'Deep', match: {}, voice: { baseVoice: 'S1' } }],
            },
            {
                id: 'half-orc', label: 'Half-Orc', nounPattern: 'half-orc',
                subtypes: [{ id: 'd', label: 'D', match: {}, voice: { baseVoice: 'S1' } }],
            },
            {
                id: 'fae', label: 'Fae', nounPattern: 'fée',
                subtypes: [{ id: 'd', label: 'D', match: {}, voice: { baseVoice: 'S1' } }],
            },
        ],
    });

    // 1. Consumed hyphen-title suffix blocks possessives/compounds while keeping age/gender, roles, intros & dialogue attribution
    assert.equal(archetypeVoice('Clara', { content: "Clara is the sprite-queen's human handmaiden." }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Aldric', { content: "Aldric is the dragon-lord's human knight." }, [], null, rules), null);
    assert.equal(matchArchetypeVoice('Bram', { content: "Bram is a goblin-king's captive. He is human." }, [], null, rules), null);
    assert.equal(archetypeVoice('Bram', { content: 'Bram is a sprite-king hunter. He is human.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Nora', { content: 'Nora is a sprite-girl.' }, [], null, { enabled: true })?.profile, 'sprite-young-female');
    assert.equal(archetypeVoice('Oren', { content: 'Oren is a sprite-elder.' }, [], null, { enabled: true })?.profile, 'sprite-old-neutral');
    assert.equal(archetypeVoice('Sprite-King', null, [], null, { enabled: true })?.profile, 'sprite-adult-neutral');
    assert.ok(testArchetypeIntroductions([{ dialogue: false, text: 'An ancient sprite-king named Oren enters.' }]).has('Oren'));
    assert.ok(archetypeIntroductions([{ dialogue: false, text: 'A young goblin-prince named Grish enters.' }], rules).has('Grish'));
    assert.equal(splitSpeech('The sprite-king says, "Enter."', { voiceArchetypes: TEST_SPRITE_ARCHETYPES }).find(s => s.dialogue)?.speaker, 'sprite-king');

    // 2. Invalid unicode cuePattern in normalizeSubtype fails closed instead of hijacking default subtype
    const cueRules = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [{
            id: 'goblin', label: 'Goblin', nounPattern: 'goblin',
            subtypes: [
                { id: 'cursed-only', match: { cuePattern: 'half\\-dead' }, voice: { baseVoice: 'S1' } },
                { id: 'default', match: {}, voice: { baseVoice: 'S1' } },
            ],
        }],
    });
    assert.equal(matchArchetypeVoice('Grish', { content: 'Grish is a cheerful goblin.' }, [], null, cueRules)?.subtype, 'default');

    // 3. Role-prefixed Story Cards keep their proper first-name alias
    assert.equal(archetypeVoice('Hearth-Sprite Pipkin', { comment: 'Hearth-Sprite Pipkin', key: ['Hearth-Sprite Pipkin', 'Pipkin'], content: 'Pipkin is an elderly hearth-sprite.' }, [], null, { enabled: true })?.profile, 'sprite-old-neutral');
    assert.ok(matchArchetypeVoice('Goblin Grish', { comment: 'Goblin Grish', key: ['Goblin Grish', 'Grish'], content: 'Grish is an elderly goblin banker.' }, [], null, rules));

    // 4. Transitive "called <Name>" & weak reverse/depart_context respect excludeRe on human cards
    assert.equal(archetypeVoice('Clara Vance', { key: ['Clara Vance', 'Clara'], content: 'Clara Vance is a kind human witch.', depart_context: 'A hearth-sprite called Clara to the kitchen during the fire.' }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Elena', { key: ['Elena'], content: 'Elena is a human detective.', depart_context: 'The goblin called Elena a liar at the bank.' }, [], null, rules), null);
    assert.equal(archetypeVoice('Clara Vance', { key: ['Clara Vance', 'Clara'], content: 'Clara Vance is a kind human witch. The hearth-sprite Clara freed still writes to her.' }, [], null, { enabled: true }), null);
    assert.equal(testArchetypeIntroductions([{ dialogue: false, text: 'A hearth-sprite called Marcus to the door.' }]).size, 0);
    assert.equal(archetypeIntroductions([{ dialogue: false, text: 'The goblin called Elena a thief.' }], rules).size, 0);

    // 5. archetypeIntroductions normalizes typographic dashes and NFD accents before nounRe pre-check
    assert.ok(archetypeIntroductions([{ dialogue: false, text: 'A young half–orc named Krag steps out.' }], rules).has('Krag'));
    assert.ok(archetypeIntroductions([{ dialogue: false, text: 'A young fe\u0301e named Lyra smiles.' }], rules).has('Lyra'));

    // 6. withReactions sameSpeaker comparator suppresses adjacent reactions across multi-word canonical names
    const cachedSpans = splitSpeech('Elena starts crying. "I can\'t do this," she whispers.');
    cachedSpans.find(s => s.dialogue).speaker = 'Elena Vance';
    const out = withReactions(cachedSpans, { sameSpeaker: (a, b) => a === b || (a === 'Elena Vance' && b === 'Elena') });
    assert.equal(out.some(s => s.reaction), false, 'Cached canonical speaker name must suppress identical adjacent reaction');
});

test('speaker identity regressions: playerName->PLAYER sameSpeaker parity, self-named bio cards with wizard mentions, and two-word transitive called', async () => {
    const { passageCast } = await import('../server/relay/voice/playback.mjs');
    const { createSceneHistory } = await import('../server/relay/voice/script.mjs');
    const { archetypeIntroductions } = await import('../server/relay/voice/archetypes.mjs');

    // 1. sameSpeaker normalizes playerName & first word to PLAYER on both first play and cached replay
    const fakeCtx = {
        history: createSceneHistory(),
        labels: new Map(),
        session: { speakerId: s => `spk-${s.toLowerCase()}` },
    };
    const chat = [{}, { is_user: false, mes: 'Alex starts crying. "I can\'t do this," Alex whispers.' }];
    const first = passageCast(fakeCtx, chat, 0, [], [], new Map(), 'Alex Mercer', true, () => '').finalize(true);
    const second = passageCast(fakeCtx, chat, 0, [], [], new Map(), 'Alex Mercer', true, () => '').finalize(true);
    assert.equal(first.spans.some(s => s.reaction), false);
    assert.equal(second.spans.some(s => s.reaction), false, 'Cached player replay must match first play and suppress adjacent reaction');
    const mixed = passageCast(fakeCtx, [{}, { is_user: false, mes: 'Alex starts crying. "I can\'t do this," you whisper.' }], 0, [], [], new Map(), 'Alex Mercer', true, () => '').finalize(false);
    assert.equal(mixed.spans.some(s => s.reaction), false);

    // 2. Self-named "<role> named <self>" in bioFields qualifies as directCard even when mentioning humans/wizards
    const rules = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [{
            id: 'goblin', label: 'Goblin', nounPattern: 'goblin',
            excludePattern: '\\b(?:human|witch|wizard|detective)\\b',
            subtypes: [{ id: 'gruff', label: 'Gruff', match: {}, voice: { baseVoice: 'S1' } }],
        }],
    });
    assert.equal(archetypeVoice('Pipkin', { key: ['Pipkin'], content: 'A young hearth-sprite named Pipkin who serves a human wizard.' }, [], null, { enabled: true })?.profile, 'sprite-young-neutral');
    assert.equal(archetypeVoice('Pipkin', { key: ['Pipkin'], content: 'He is a young hearth-sprite named Pipkin who serves a human wizard.' }, [], null, { enabled: true })?.profile, 'sprite-young-male');
    assert.ok(matchArchetypeVoice('Grish', { key: ['Grish'], content: 'A gnarled goblin named Grish who guards the vaults from human thieves.' }, [], null, rules));

    // 3. Two-word transitive "called <First Last> <complement>" stays rejected
    assert.equal(testArchetypeIntroductions([{ dialogue: false, text: 'A hearth-sprite called Marcus Vance to the door.' }]).size, 0);
    assert.equal(archetypeIntroductions([{ dialogue: false, text: 'The goblin called Elena Vance a liar.' }], rules).size, 0);
    assert.equal(archetypeVoice('Marcus', { key: ['Marcus', 'Marcus Vance'], content: 'Marcus is a young scholar.' }, ['A hearth-sprite called Marcus Vance to the door.'], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Elena', { key: ['Elena', 'Elena Vance'], content: 'Elena is a sharp investigator.' }, ['The goblin called Elena Vance a liar.'], null, rules), null);

    // 4. Strict-case surname prefix keeps legitimate "<role> called <Name> <verb> <prep|article>" introductions & blocks transitive/possessive "named"
    assert.ok(testArchetypeIntroductions([{ dialogue: false, text: 'A hearth-sprite called Pipkin stepped into the room.' }]).has('Pipkin'));
    assert.equal(archetypeVoice('Pipkin', { key: ['Pipkin'], content: 'A young hearth-sprite called Pipkin serves the manor.' }, [], null, { enabled: true })?.profile, 'sprite-young-neutral');
    assert.ok(archetypeIntroductions([{ dialogue: false, text: 'An elderly goblin called Grish peered over the counter.' }], rules).has('Grish'));
    assert.ok(matchArchetypeVoice('Grish', { key: ['Grish'], content: 'A gnarled goblin called Grish guards the vaults.' }, [], null, rules));
    assert.equal(archetypeVoice('Clara', { key: ['Clara'], content: 'Clara is a human witch. The sprite-king named Clara his champion.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Arthur', { key: ['Arthur'], content: 'Arthur is not a sprite. The sprite-king named Arthur his heir.' }, [], null, { enabled: true }), null);
    assert.equal(archetypeVoice('Clara', { key: ['Clara'], content: "Clara is a human witch. A hearth-sprite named Clara's father in the testimony." }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Elena', { key: ['Elena'], content: 'Elena is a human detective. The goblin named Elena as a suspect.' }, [], null, rules), null);

    // 5. Single- and two-word possessives ('s / ’s) stay blocked in intros, reverse, and self-named cards
    assert.equal(testArchetypeIntroductions([{ dialogue: false, text: "A hearth-sprite called Marcus's name. A hearth-sprite called Marcus Vance's name." }]).size, 0);
    assert.equal(archetypeIntroductions([{ dialogue: false, text: "The goblin called Elena's name. The goblin called Elena Vance’s name." }], rules).size, 0);
    assert.equal(archetypeVoice('Clara', { key: ['Clara'], content: "Clara is a human witch. A hearth-sprite named Clara Vance's father in the testimony." }, [], null, { enabled: true }), null);
    assert.equal(matchArchetypeVoice('Elena', { key: ['Elena'], content: "Elena is a human detective. The goblin named Elena Vance's brother in the testimony." }, [], null, rules), null);
});

test('voice playback: World-Rules-tuned choices win over untuned allChoices so dramatic lines preserve actor identity & cue remaps', async () => {
    const { planPassage, speakChunk } = await import('../server/relay/voice/playback.mjs');
    const { createReplayBudget, createVoiceAhead } = await import('../server/relay/voice/cache.mjs');
    const { StoryVoices } = await import('../server/relay/voice/session.mjs');
    const { createSceneHistory } = await import('../server/relay/voice/script.mjs');

    const makeWav = (fillByte) => makePcmWav({ frames: 3000, fillByte });

    const baseWav = makeWav(0x11);
    const cryWav = makeWav(0x22);
    const whineWav = makeWav(0x33);
    const rawPresets = [{
        id: 'P1',
        defaultFor: 'Pippin',
        forPlayer: false,
        pronunciation: '',
        hash: 'a'.repeat(64),
        hasPerformance: true,
        base: {
            transcript: 'Base actor line.',
            seed: 331,
            performance: { temperature: 0.7, top_p: 0.96 },
            read: () => Buffer.from(baseWav),
        },
        rawStyles: {
            cry: { transcript: 'Cry cue line.', seed: 444, performance: { temperature: 0.8, top_p: 0.96 }, read: () => Buffer.from(cryWav) },
            sob: { transcript: 'Sob cue line.', seed: 445, performance: { temperature: 0.8, top_p: 0.96 }, read: () => Buffer.from(cryWav) },
            whine: { transcript: 'Raw whine line.', seed: 555, performance: { temperature: 0.79, top_p: 0.96 }, read: () => Buffer.from(whineWav) },
        },
        manifestStyles: {},
    }];

    const worldRules = {
        enabled: true,
        voicePresets: { allowDefaultPresets: true },
        voicePerformance: {
            cues: { P1: { whine: 'normal' } },
        },
    };
    const choices = presetsForRules(rawPresets, worldRules);
    const allChoices = presetsForRules(rawPresets);

    const renderedJobs = [];
    const fakeWorker = {
        directTts: false,
        available: () => true,
        render: async (job) => {
            renderedJobs.push({
                text: job.text,
                transcript: job.transcript,
                delivery: job.performance?.delivery,
                hasIdentity: Buffer.isBuffer(job.identity),
                identitySample: job.identity ? job.identity[44] : null,
                audioSample: job.audio ? job.audio[44] : null,
            });
            return makeWav(0x44);
        },
    };

    const msg = { is_user: false, is_system: false, mes: '"I am so sorry," Pippin sobbed quietly. "It is not fair," Pippin whined.' };
    const chat = [{ chat_metadata: { integrity: 'vp-1', book: 'Book1' } }, msg];
    const rows = [{ book: 'Book1', key: 'k1', revision: 'r1', entry: { uid: 0, comment: 'Pippin', depart_type: 'character', key: ['Pippin'] } }];
    const session = new StoryVoices({ render: async () => makeWav(0x44), card: { read: () => null, publish: () => false } });
    const ctx = {
        dirs: { worlds: os.tmpdir() },
        key: path.join(os.tmpdir(), 'vp-test.jsonl'),
        meta: chat[0].chat_metadata,
        books: [],
        read: () => chat,
        current: () => true,
        session,
        labels: new Map(),
        plans: new Map(),
        replay: createReplayBudget().open(),
        history: createSceneHistory(),
        lifetime: new AbortController(),
    };
    const pippinId = session.speakerId('pippin');
    const preferred = id => (id === pippinId ? choices[0] : null);

    const planned = await planPassage({
        ctx, body: { index: 0, mode: 'dialogue', expected: msg.mes },
        signal: new AbortController().signal, draft: null,
        deps: {
            rows, choices, player: null, preferred, live: () => {}, busy: () => false,
            shareCast: (_k, fn) => fn(), castPassage: async () => null, predict: () => {}, worldRules,
        },
    });
    assert.equal(planned.count, 2);

    const deps = {
        worker: fakeWorker, ahead: createVoiceAhead(fakeWorker),
        rows, choices, allChoices, player: null, preferred, options: { recipes: [] },
        live: () => {}, design: () => async () => ({}), busy: () => false, worldRules, cancelPreseed: null,
    };
    const signal = new AbortController().signal;
    await speakChunk({ ctx, body: { token: planned.token, part: 0 }, signal, draft: null, emit: null, deps });
    await speakChunk({ ctx, body: { token: planned.token, part: 1 }, signal, draft: null, emit: null, deps });

    assert.equal(renderedJobs.length, 2);
    // Part 0 ("sobbed" -> sob/cry): MUST keep actor baseWav as `identity` and carry delivery metadata!
    assert.equal(renderedJobs[0].hasIdentity, true, 'Dramatic delivery must pass actor base recording as identity (not zero it out via untuned allChoices)');
    assert.equal(renderedJobs[0].identitySample, 0x11, 'identity WAV must be the actor base recording');
    assert.ok(renderedJobs[0].delivery, 'performance.delivery must be preserved from World-Rules-tuned choices');
    // Part 1 ("whined" -> mapped to normal by worldRules.voicePerformance.cues.P1.whine): MUST use baseWav, NOT raw whineWav!
    assert.equal(renderedJobs[1].delivery, 'whine');
    assert.equal(renderedJobs[1].transcript, 'Base actor line.', 'World-Rules cue remap whine->normal must win over untuned allChoices');
    assert.equal(renderedJobs[1].audioSample, 0x11, 'Remapped whine->normal cue must read base actor WAV');
    assert.equal(renderedJobs[1].identitySample, 0x11, 'Identity must remain the base actor WAV');

    // previousConversation must honor custom worldRules archetype nounPattern role tags
    const archRules = {
        enabled: true,
        voiceArchetypes: { enabled: true, archetypes: [{ id: 'sprite', nounPattern: 'frost sprite', thirdPersonSpeech: true }] },
    };
    const roleChat = [{}, { is_user: false, mes: '"Wait for me," the frost sprite whispered.' }, { is_user: false, mes: 'Silence.' }];
    assert.match(previousConversation(roleChat, 1, null, 3, archRules), /^frost sprite: Wait for me/);
    assert.equal(previousConversation(roleChat, 1, null, 3, null).includes('frost sprite:'), false);
});

test('voice attribution: same-paragraph pronoun continuation recovers vocative-rejected 2nd quote without misattributing speaker switches', async () => {
    const { parsePassage, startAttribution } = await import('../server/relay/voice/script.mjs');

    const rows = [
        { book: 'B', key: 'k1', revision: 'r1', entry: { uid: 0, comment: 'Bram', depart_type: 'character', key: ['Bram'] } },
        { book: 'B', key: 'k2', revision: 'r2', entry: { uid: 1, comment: 'Mira', depart_type: 'character', key: ['Mira'] } },
        { book: 'B', key: 'k3', revision: 'r3', entry: { uid: 2, comment: 'Orin', depart_type: 'character', key: ['Orin'] } },
    ];

    // 1. Positive case: Quote 1 resolves to Bram; 2-sentence pronoun beat mentions Orin and ends with speech verb + comma;
    // Quote 2 addresses Mira and the caster hallucinates "Mira" -> MUST recover to Bram (not Narrator!).
    const text1 = [
        'Bram wipes his hands on his apron and steps toward the hall.',
        '"Yes, right away!" He scoops Orin gently onto his shoulder. He raises his voice toward the kitchen, "Mira, bring the lantern now!"',
    ].join('\n\n');
    const t1 = startAttribution(parsePassage(text1), {
        rows, defaults: ['Bram', 'Mira'], player: true, scene: { prior: new Map() },
    });
    await t1.finish(async () => ({ 1: 'Bram', 2: 'Mira' }), '');
    const q1 = t1.spans.filter(s => s.dialogue);
    assert.equal(q1.length, 2);
    assert.equal(q1[0].speaker, 'Bram');
    assert.equal(q1[1].speaker, 'Bram', 'Same-paragraph pronoun beat ending in speech verb must carry Bram across vocative rejection');

    // 2. Negative case: coordinated clause with another character ("and Mira calls out") MUST NOT be hijacked by Bram!
    const text2 = [
        'Bram checks his satchel.',
        '"Stay put." He turns and Mira calls out, "Bram, behind you!"',
    ].join('\n\n');
    const t2 = startAttribution(parsePassage(text2), {
        rows, defaults: ['Bram', 'Mira'], player: true, scene: { prior: new Map() },
    });
    await t2.finish(async () => ({ 1: 'Bram', 2: 'Bram' }), '');
    const q2 = t2.spans.filter(s => s.dialogue);
    assert.equal(q2[0].speaker, 'Bram');
    assert.notEqual(q2[1].speaker, 'Bram', 'Quote addressing Bram after "and Mira calls out" must never be attributed to Bram');

    // 3. Negative case: pronoun mismatch against established speaker pronoun ("Mira ... her ..." then "He shakes his head,") MUST NOT carry Mira!
    const text3 = [
        'Mira wipes her brow and steps back.',
        '"Hold on." He shakes his head, "Orin, wait!"',
    ].join('\n\n');
    const t3 = startAttribution(parsePassage(text3), {
        rows, defaults: ['Bram', 'Mira', 'Orin'], player: true, scene: { prior: new Map() },
    });
    await t3.finish(async () => ({ 1: 'Mira', 2: 'Orin' }), '');
    const q3 = t3.spans.filter(s => s.dialogue);
    assert.equal(q3[0].speaker, 'Mira');
    assert.equal(q3[1].speaker, '', 'Conflicting pronoun against prior paragraph must stay unresolved rather than carry Mira');
});

test('voice worker & image quant regressions: 8bit quant parsing, progressive PCM worker isolation, and 8/24-bit WAV normalizer', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { scanImageCategory } = await import('../server/relay/image_models.mjs');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');
    const { normalizeAudioTo24kWav, silentRefWav } = await import('../server/relay/voice/presets.mjs');

    // 1. image_models.mjs: underscore-delimited *_8bit must report '8-bit', not '4-bit'
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-p110-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const mDir = path.join(tmp, 'standard', 'flux2_klein_8bit');
    fs.mkdirSync(mDir, { recursive: true });
    fs.writeFileSync(path.join(mDir, 'model_index.json'), '{}');
    const scanned = scanImageCategory(tmp, 'standard');
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].quant, '8-bit', 'underscore *_8bit model folder must parse as 8-bit');

    // 2. Throwing inside active.piece(pcm) (client disconnect) must NOT SIGKILL the shared MLX worker!
    let spawns = 0;
    let kills = 0;
    const validWav = silentRefWav();
    const fakeLaunch = () => {
        spawns++;
        const proc = new EventEmitter();
        proc.stdout = new PassThrough();
        proc.stdin = new PassThrough();
        proc.pid = 99990 + spawns;
        proc.kill = () => { kills++; };
        proc.stdin.on('data', (chunk) => {
            const lines = chunk.toString('utf8').trim().split('\n').filter(Boolean);
            for (const _line of lines) {
                setImmediate(() => {
                    proc.stdout.write(`pcm ${Buffer.alloc(480).toString('base64')}\n`);
                    proc.stdout.write(`pcm ${Buffer.alloc(480).toString('base64')}\n`);
                    proc.stdout.write(`${validWav.toString('base64')}\n`);
                });
            }
        });
        setImmediate(() => proc.stdout.write('imported\n'));
        return proc;
    };
    const worker = createSpeechWorker(() => false, { backend: 'mlx', available: () => true, launch: fakeLaunch });
    t.after(() => worker.close());

    let pieceCalls = 0;
    const wav1 = await worker.render({ text: 'First sentence', seed: 1 }, undefined, () => {
        pieceCalls++;
        throw new Error('Client disconnected mid-stream');
    });
    assert.ok(Buffer.isBuffer(wav1), 'worker job must still resolve cleanly after piece() throws');
    assert.equal(pieceCalls, 1, 'throwing piece() callback must be detached immediately');
    assert.equal(kills, 0, 'throwing piece() callback must NEVER SIGKILL the shared MLX worker');
    const wav2 = await worker.render({ text: 'Second sentence', seed: 2 });
    assert.ok(Buffer.isBuffer(wav2));
    assert.equal(spawns, 1, 'second request must reuse the exact same warm MLX worker process');

    // 4. P2: WAV normalizer handles 8-bit and 24-bit PCM cleanly and rejects sampleRate === 0
    const mkCustomWav = (bits, sampleRate, dataBuf) => {
        const hdr = Buffer.alloc(44);
        hdr.write('RIFF', 0);
        hdr.writeUInt32LE(36 + dataBuf.length, 4);
        hdr.write('WAVEfmt ', 8);
        hdr.writeUInt32LE(16, 16);
        hdr.writeUInt16LE(1, 20); // PCM
        hdr.writeUInt16LE(1, 22); // mono
        hdr.writeUInt32LE(sampleRate, 24);
        hdr.writeUInt32LE(sampleRate * (bits / 8), 28);
        hdr.writeUInt16LE(bits / 8, 32);
        hdr.writeUInt16LE(bits, 34);
        hdr.write('data', 36);
        hdr.writeUInt32LE(dataBuf.length, 40);
        return Buffer.concat([hdr, dataBuf]);
    };
    const norm8 = normalizeAudioTo24kWav(mkCustomWav(8, 24000, Buffer.from([128, 255, 0, 128])));
    assert.equal(norm8.readUInt32LE(24), 24000);
    assert.equal(norm8.readUInt16LE(34), 16);
    const norm24 = normalizeAudioTo24kWav(mkCustomWav(24, 24000, Buffer.from([0x00, 0x00, 0x40, 0x00, 0x00, 0xc0])));
    assert.equal(norm24.readUInt32LE(24), 24000);
    assert.throws(() => normalizeAudioTo24kWav(mkCustomWav(16, 0, Buffer.alloc(8))), { code: 'worker_audio' });
});

test('Spec-driven painter.py: profile compilation, HF/XDG cache, pose/edit literals, loaded_model() ref drop, and unified batch planning', async (t) => {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const painterDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'relay');
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-painter-py-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const fakeHf = path.join(tmp, 'custom-hf');
    const fakeXdg = path.join(tmp, 'custom-xdg');
    fs.mkdirSync(path.join(fakeHf, 'hub', 'models--Qwen--Qwen-Image-2.1-Turbo', 'snapshots', 'rev1', 'transformer'), { recursive: true });
    const campPainterJson = JSON.stringify(normalizeWorldRules({ ...SAMPLE_CAMPAIGN, enabled: true }).painter);

    const result = JSON.parse(execFileSync(py, ['-B', '-c', `
import json, os, sys, weakref
sys.path.insert(0, ${JSON.stringify(painterDir)})
import painter

# 0. Generic isolation, campaign profile compilation, pose stripPattern/alt_ref_key, literal {} braces, and HF/XDG cache env vars
generic = painter.compile_painter_profile({})
camp = painter.compile_painter_profile(json.loads(${JSON.stringify(campPainterJson)}))
pol_item = painter.prepare_item({"id": "p1", "prompt": "Senator Vance is a guildmaster."}, [], True, generic)
pose_prof = painter.compile_painter_profile({
    "subjectNoun": "sprite",
    "poseStates": [
        {"id": "wings", "trigger": "wings flared", "stripPattern": "wings\\\\s+up", "editPrompt": "Raise {who} wings in {dramatic} light.", "editRepeats": 1},
        {"id": "down", "trigger": "wings folded", "altRefKey": "ref_scared", "editPrompt": "Fold {who} wings.", "editRepeats": 1},
    ],
})
pose_id, plain = painter.detect_pose_state("A sprite with wings up, wings flared", [{"name": "Pip"}], pose_prof)
pose_passes = painter.edit_passes({"_pose_id": pose_id, "_chars": 1, "prompt": "A sprite", "_refs": []}, pose_prof)
os.environ["HF_HOME"] = ${JSON.stringify(fakeHf)}; os.environ["HF_HUB_CACHE"] = ""
hf_hub = painter._hf_hub_cache(); qwen_avail = painter.qwen21_available()
os.environ["HF_HOME"] = ""; os.environ["XDG_CACHE_HOME"] = ${JSON.stringify(fakeXdg)}
xdg_hub = painter._hf_hub_cache()

# 1. Every spec in image-model-specs.json has a declarative loader entry
specs_match = set(painter._MODEL_LOADERS.keys()) == set(painter.IMAGE_MODEL_SPECS.keys())

# 2. loaded_model() guarantees model refcount hits 0 BEFORE release_metal_cache() even while handle stays bound
events = []
class FakeModel:
    def __init__(self, tag):
        self.tag = tag
    def generate_image(self, **kw):
        events.append(("gen", self.tag, kw))
        return type("Pic", (), {"image": None})()

orig_load = painter.load_custom_model
orig_release = painter.release_metal_cache
refs = []
alive_at_release = []

def fake_load(spec, loras=()):
    if spec.get("fail"):
        raise RuntimeError("boom")
    m = FakeModel(spec.get("name") or spec.get("kind"))
    refs.append(weakref.ref(m))
    return m

def fake_release():
    alive_at_release.append([r() is not None for r in refs])

painter.load_custom_model = fake_load
painter.release_metal_cache = fake_release

# Normal exit
with painter.loaded_model({"kind": "z-image-turbo", "name": "Z1"}) as handle:
    alive_inside = refs[-1]() is not None
    painter.generate_with_custom(handle, handle.spec, {"seed": 7, "width": 896, "height": 1152}, "hello")
handle_after_alive = refs[-1]() is not None  # handle is STILL in local scope!
try:
    handle.generate_image(prompt="after")
    post_use_raised = False
except RuntimeError:
    post_use_raised = True

# Exception exit + fallback spec
exc_caught = False
try:
    with painter.loaded_model({"kind": "qwen-image-2.1-turbo", "fail": True}, fallback_spec={"kind": "z-image-turbo", "name": "FallbackZ"}) as fb:
        fb_name = fb.spec["name"]
        raise ValueError("inside")
except ValueError:
    exc_caught = True

# 3. Unified batch planning routes custom, auto Qwen (with Z-Image fallback), auto Z-Image, and auto ref-editor (Qwen-2.1 preferred, Klein fallback)
batches, klein_items, klein_spec = painter.plan_batches({
    "model": "/tmp/zimage",
    "items": [
        {"id": "c1", "prompt": "A brass lantern", "seed": 1, "width": 896, "height": 1152,
         "image_model": {"kind": "flux2-klein-4b", "path": "/tmp/k4", "name": "Custom Klein"}},
        {"id": "q1", "prompt": "A misty pier at dawn", "seed": 2, "width": 896, "height": 1152},
    ],
}, [], True, True, painter._DEFAULT_PROFILE)
_, _, fallback_ref_spec = painter.plan_batches({"model": "/tmp/zimage", "items": []}, [], True, False, painter._DEFAULT_PROFILE)

# 4. Qwen dimMultiple=32 clamping + fixed_steps=8 + seed_offset
painter.generate_with_custom(FakeModel("Q"), {"kind": "qwen-image-2.1-turbo", "fixed_steps": 8}, {"seed": 10, "width": 880, "height": 1136, "steps": 15}, "pier", seed_offset=101)

painter.load_custom_model = orig_load
painter.release_metal_cache = orig_release

bad_re = [
    '(a+)+', '((a+))+', '((a*b)+)+', '(a|aa)+', '((a|b))+', '(a+){2,}', '((a){3}){3}', '(a)\\\\1',
    '(a?)+', 'a?' * 15, '(a?)' * 15, r'(?:\\s+(?:and|or|the))*',
]
long_alt = r'\\b(?:' + '|'.join(f'creature{i}s?' for i in range(30)) + r')\\b'
bounded_strip = r'\\b(ears?)\\b[^,.;]{0,60}?\\b(?:perked?|droop(?:s|ed|ing)?)\\b(?:\\s+(?:and|flat|down|against|the|sides?|of|his|head)){0,8}'
good_re = [
    (r'\\b(?:man|woman|boy|girl)s?\\b', 400),
    (r'\\bin an? ((?:(?:dirty|stained|old|tattered),?\\s+){0,4})work-?smock\\b(?!\\s+(?:tunic|worn|as\\b|that\\b))', 800),
    (long_alt, 2400),
    (bounded_strip, 1000),
]

# 5. Long othersPattern + bounded stripPattern compile cleanly, klein_refs deduplicates LoRA chars vs Story Card refs,
#    klein_prompt honors loras.json "looks", and addon_first + tagged other people triggers scene_scale
rich_prof = painter.compile_painter_profile({
    "subjectNoun": "hearth-sprite",
    "othersPattern": long_alt,
    "genericLookStripPattern": "every hearth-sprite looks like Bramble[^.\\\\[\\\\n]*?not humans",
    "poseStates": [{"id": "down", "trigger": "ears flat", "stripPattern": bounded_strip}],
})
fake_lora_a = os.path.join(${JSON.stringify(tmp)}, "a.safetensors")
fake_lora_b = os.path.join(${JSON.stringify(tmp)}, "b.safetensors")
fake_ref_a = os.path.join(${JSON.stringify(tmp)}, "a.png")
fake_ref_b = os.path.join(${JSON.stringify(tmp)}, "b.png")
fake_ref_pet = os.path.join(${JSON.stringify(tmp)}, "pet.jpg")
for fp in (fake_lora_a, fake_lora_b, fake_ref_a, fake_ref_b, fake_ref_pet):
    open(fp, "wb").write(b"x")
rules_dedup = [
    {"trigger": "sprA", "name": "Pipkin", "path": fake_lora_a, "ref": fake_ref_a, "scale": 1.0, "scene_scale": 0.85, "looks": "pointed ears and ember eyes"},
    {"trigger": "sprB", "name": "Bramble", "path": fake_lora_b, "ref": fake_ref_b, "scale": 1.0, "scene_scale": 0.7, "addon_first": True},
    {"trigger": "puffling", "ref": fake_ref_pet, "ref_only": True, "who": "the pufflings", "plain": "pug-faced, long-haired guinea pig", "plain_plural": "pug-faced, long-haired guinea pigs"},
]
k_refs = painter.klein_refs({
    "prompt": "Alex smiles as sprA, Pipkin pats a puffling.",
    "_people": [
        {"name": "Alex", "ref": "alex-img", "person": True},
        {"name": "Pipkin", "ref": "dup-pipkin-img", "person": True},
    ],
}, rules_dedup, True, rich_prof)
k_prompt = painter.klein_prompt(
    "Alex stands next to Pipkin and Bramble beside Milo, a mahogany puffling, while Sunny, a golden puffling, curls nearby. The puffling curls up by Alex's boots. sprA, Pipkin the sprite. every hearth-sprite looks like Bramble: tiny, not humans. The puffling is a tiny kitten-sized creature with a tail.",
    [
        {"name": "Alex", "ref": "alex-img", "person": True},
        rules_dedup[0],
        rules_dedup[1],
        {"name": "Milo", "ref": "milo-img", "person": True},
    ],
    rules_dedup,
    rich_prof,
)
k_prompt_qwen = painter.klein_prompt(
    "Alex stands next to Pipkin and Bramble beside Milo, a mahogany puffling, while Sunny, a golden puffling, curls nearby. The puffling curls up by Alex's boots. sprA, Pipkin the sprite. every hearth-sprite looks like Bramble: tiny, not humans. The puffling is a tiny kitten-sized creature with a tail.",
    [
        {"name": "Alex", "ref": "alex-img", "person": True},
        rules_dedup[0],
        rules_dedup[1],
        {"name": "Milo", "ref": "milo-img", "person": True},
    ],
    rules_dedup,
    rich_prof,
    ref_tag_style="angle",
)
# When Milo (a puffling) already has a person portrait, generic ref_only puffling photo must be omitted even at max_refs=6
k_refs_no_dup_species = painter.klein_refs({
    "prompt": "Alex smiles as Pipkin pats Milo, a mahogany puffling, while Sunny, a golden puffling, curls nearby.",
    "_people": [
        {"name": "Alex", "ref": "alex-img", "person": True},
        {"name": "Milo", "ref": "milo-img", "person": True},
    ],
}, rules_dedup, True, rich_prof, max_refs=6)
# 6. Per-character poseStates matchPattern: each character picks its OWN altRefKey independently in the same scene
fake_ref_a_scared = os.path.join(${JSON.stringify(tmp)}, "a-scared.png")
fake_ref_b_smile = os.path.join(${JSON.stringify(tmp)}, "b-smile.png")
for fp in (fake_ref_a_scared, fake_ref_b_smile):
    open(fp, "wb").write(b"x")
per_char_prof = painter.compile_painter_profile({
    "subjectNoun": "hearth-sprite",
    "poseStates": [
        {"id": "scared", "matchPattern": r"\\b(?:cower|terrif|scared|frighten|ears?\\s+pinned)\\w*", "altRefKey": "ref_scared", "refLineSingle": "{name} looks frightened with ears pinned flat back."},
        {"id": "smiling", "matchPattern": r"\\b(?:smil|grin|beam)\\w*", "altRefKey": "ref_smiling"},
    ],
})
per_char_rules = [
    {"trigger": "sprA", "name": "Pipkin", "path": fake_lora_a, "ref": fake_ref_a, "ref_scared": fake_ref_a_scared},
    {"trigger": "sprB", "name": "Bramble", "path": fake_lora_b, "ref": fake_ref_b, "ref_smiling": fake_ref_b_smile},
]
pc_refs_mixed = painter.klein_refs({
    "prompt": "Alex smiles warmly. Terrified, sprA, Pipkin cowers by the door, while sprB, Bramble watches quietly with his mouth closed.",
    "_people": [{"name": "Alex", "ref": "alex-img", "person": True}],
}, per_char_rules, True, per_char_prof, max_refs=6)
pc_refs_both = painter.klein_refs({
    "prompt": "sprA, Pipkin cowers with his ears pinned back, while sprB, Bramble gives an awkward smile up at Alex.",
    "_people": [{"name": "Alex", "ref": "alex-img", "person": True}],
}, per_char_rules, True, per_char_prof, max_refs=6)
pc_prompt_mixed = painter.klein_prompt(
    "Alex smiles warmly. Terrified, sprA, Pipkin cowers by the door, while sprB, Bramble watches quietly with his mouth closed.",
    pc_refs_mixed, per_char_rules, per_char_prof, ref_tag_style="angle",
)
# Solo addon_first stays on Z-Image LoRA + translates ref_only plain species on no-ref direct/Try items
addon_solo = painter.prepare_item({
    "id": "addon-solo",
    "prompt": "sprB, Bramble cleans the hearth.",
}, rules_dedup, True, rich_prof)
addon_direct = painter.prepare_item({
    "id": "addon-direct",
    "prompt": "sprA, Pipkin and sprB, Bramble greet Alex beside a puffling. [ref: Alex = user/images/N/alex.jpg]",
    "refs": False,
}, rules_dedup, True, rich_prof)
# Multi-character scene with addon_first + tagged portrait ref (or ref_only) routes to FLUX.2 klein when addon_first has a ref
orig_tagged = painter.tagged_people
painter.tagged_people = lambda _it: [{"name": "Alex", "ref": "alex-img", "person": True}]
addon_multi = painter.prepare_item({
    "id": "addon-multi",
    "prompt": "sprA, Pipkin and sprB, Bramble greet Alex beside a puffling. [ref: Alex = user/images/N/alex.jpg]",
}, rules_dedup, True, rich_prof)
painter.tagged_people = orig_tagged
qwen_call = events[-1][2]
print(json.dumps({
    "specs_match": specs_match,
    "alive_inside": alive_inside,
    "alive_at_release": alive_at_release,
    "handle_after_alive": handle_after_alive,
    "post_use_raised": post_use_raised,
    "fb_name": fb_name,
    "exc_caught": exc_caught,
    "batch_kinds": [b["spec"]["kind"] for b in batches],
    "qwen_has_fallback": batches[1]["fallback_spec"]["kind"] == "z-image-turbo",
    "klein_count": len(klein_items),
    "klein_spec_kind": klein_spec["kind"],
    "fallback_ref_spec_kind": fallback_ref_spec["kind"],
    "qwen_call": qwen_call,
    "generic_others": painter.others_in("Senator Vance is a guildmaster.", generic),
    "generic_loras": painter.lora_rules("/tmp/nonexistent/zimage", generic),
    "generic_edits": painter.edit_passes(pol_item, generic),
    "camp_others": painter.others_in("Clara is a guildmaster.", camp),
    "bad_all_none": all(painter._safe_regex(p) is None for p in bad_re),
    "good_all_ok": all(painter._safe_regex(p, max_len=ml) is not None for p, ml in good_re),
    "rich_others_match": painter.others_in("A creature25 steps in.", rich_prof),
    "rich_strip_ok": rich_prof["poses"][0]["strip"] is not None,
    "klein_dedup_names": [r.get("name") or r.get("trigger") for r in k_refs],
    "klein_clean_tail": ("Pipkin the sprite" not in k_prompt) and ("kitten-sized" not in k_prompt) and ("every hearth-sprite looks like" not in k_prompt) and (".." not in k_prompt),
    "klein_keeps_narrative": "The puffling curls up by Alex's boots." in k_prompt,
    "klein_species_link": ("Milo and the other pufflings look like the puffling in image 4" in k_prompt) and ("pug-faced, long-haired guinea pig" not in k_prompt),
    "klein_single_img4": k_prompt.count("image 4") == 1,
    "qwen_angle_tags": ("<image1>" in k_prompt_qwen) and ("<image4>" in k_prompt_qwen) and (k_prompt_qwen.count("<image4>") == 1),
    "refs_omit_redundant_species": [r.get("name") or r.get("trigger") for r in k_refs_no_dup_species],
    "pc_mixed": {r.get("name"): os.path.basename(str(r.get("ref"))) for r in pc_refs_mixed if not r.get("person")},
    "pc_both": {r.get("name"): os.path.basename(str(r.get("ref"))) for r in pc_refs_both if not r.get("person")},
    "pc_prompt_has_name_line": "Pipkin looks frightened with ears pinned flat back." in pc_prompt_mixed,
    "addon_solo_refs": len(addon_solo["_refs"]),
    "addon_solo_loras": [[os.path.basename(p), s] for p, s in addon_solo["_loras"]],
    "addon_other_people": addon_direct["_other_people"],
    "addon_loras": [[os.path.basename(p), s] for p, s in addon_direct["_loras"]],
    "addon_direct_plain": "pug-faced, long-haired guinea pig" in addon_direct["_paint"],
    "addon_multi_refs": [r.get("name") or r.get("trigger") for r in addon_multi["_refs"]],
    "pose_id": pose_id,
    "plain": plain,
    "pose_edit": pose_passes[0][0] if pose_passes else "",
    "alt_ref": next(p["alt_ref_key"] for p in pose_prof["poses"] if p["id"] == "down"),
    "hf_hub": hf_hub,
    "qwen_avail": qwen_avail,
    "xdg_hub": xdg_hub,
}))`], { encoding: 'utf8' }).trim());

    assert.equal(result.generic_others, false);
    assert.deepEqual(result.generic_loras, []);
    assert.deepEqual(result.generic_edits, []);
    assert.equal(result.camp_others, true);
    assert.equal(result.bad_all_none, true, 'Python _safe_regex must reject ReDoS patterns');
    assert.equal(result.good_all_ok, true, 'Python _safe_regex must accept bounded World Rules regexes');
    assert.equal(result.rich_others_match, true, 'Long othersPattern with >16 plural ? suffixes must compile and match');
    assert.equal(result.rich_strip_ok, true, 'Bounded poseState stripPattern >400 chars must compile');
    assert.deepEqual(result.klein_dedup_names, ['Alex', 'Pipkin', 'puffling'], 'klein_refs must deduplicate Story Card ref and align image order with prompt reading order');
    assert.equal(result.klein_clean_tail, true, 'klein_prompt must strip redundant Z-Image LoRA caption, generic lookalike & definitional species note sentences cleanly');
    assert.equal(result.klein_keeps_narrative, true, 'klein_prompt must preserve narrative action sentences starting with species nouns');
    assert.equal(result.klein_species_link, true, 'klein_prompt must fold unpictured species members into the pictured creature member ref line without leaking no-ref plain text');
    assert.equal(result.klein_single_img4, true, 'klein_prompt must mention each reference image number only once so no subject overpowers adjacent characters');
    assert.equal(result.qwen_angle_tags, true, 'Qwen-Image 2.1 angle refTagStyle must emit single-mention <image1>..<imageN> tags');
    assert.deepEqual(result.refs_omit_redundant_species, ['Alex', 'Milo'], 'klein_refs must omit generic ref_only species image when a named member portrait already pictures that species');
    assert.deepEqual(result.pc_mixed, { Pipkin: 'a-scared.png', Bramble: 'b.png' }, 'Alex smiling must NOT swap quiet Bramble to ref_smiling while terrified Pipkin gets ref_scared');
    assert.deepEqual(result.pc_both, { Pipkin: 'a-scared.png', Bramble: 'b-smile.png' }, 'Pipkin and Bramble must independently pick ref_scared and ref_smiling in the same scene');
    assert.equal(result.pc_prompt_has_name_line, true, 'per-character poseState refLineSingle must interpolate {name} for only the matching character');
    assert.equal(result.addon_solo_refs, 0, 'solo addon_first character must stay on Z-Image LoRA');
    assert.deepEqual(result.addon_solo_loras, [['b.safetensors', 1.0]]);
    assert.equal(result.addon_other_people, true, 'prepare_item must detect non-LoRA tagged people even when refs are off');
    assert.deepEqual(result.addon_loras, [['a.safetensors', 0.85], ['b.safetensors', 0.7]], 'multi-LoRA scenes with other people must use scene_scale instead of 1.0 + 1.0');
    assert.equal(result.addon_direct_plain, true, 'no-ref Z-Image path must expand ref_only plain species description');
    assert.deepEqual(result.addon_multi_refs, ['Pipkin', 'Bramble', 'Alex', 'puffling'], 'addon_first with ref must yield to FLUX.2 klein when other portrait/species refs are present');
    assert.equal(result.pose_id, 'wings');
    assert.equal(result.plain, 'A sprite with');
    assert.equal(result.pose_edit, "Raise the sprite's wings in {dramatic} light.", 'editPrompt with literal {} braces must not crash');
    assert.equal(result.alt_ref, 'ref_scared');
    assert.equal(result.hf_hub, path.join(fakeHf, 'hub'));
    assert.equal(result.qwen_avail, true);
    assert.equal(result.xdg_hub, path.join(fakeXdg, 'huggingface', 'hub'));
    assert.equal(result.specs_match, true, 'All image-model-specs.json kinds must exist in _MODEL_LOADERS');
    assert.equal(result.alive_inside, true);
    assert.deepEqual(result.alive_at_release, [[false], [false, false]], 'Model refcount must drop to 0 BEFORE release_metal_cache() on both normal and exception exit');
    assert.equal(result.handle_after_alive, false, 'Retaining handle in caller scope must not keep MLX model alive');
    assert.equal(result.post_use_raised, true);
    assert.equal(result.fb_name, 'FallbackZ');
    assert.equal(result.exc_caught, true);
    assert.deepEqual(result.batch_kinds, ['flux2-klein-4b', 'qwen-image-2.1-turbo']);
    assert.equal(result.qwen_has_fallback, true);
    assert.equal(result.klein_count, 0);
    assert.equal(result.klein_spec_kind, 'qwen-image-2.1-turbo', 'Auto ref-editor must prefer Qwen-Image 2.1 Turbo when installed');
    assert.equal(result.fallback_ref_spec_kind, 'flux2-klein-4b', 'Auto ref-editor must fall back to FLUX.2 klein 4B when Qwen-Image 2.1 is absent');
    assert.equal(result.qwen_call.num_inference_steps, 8);
    assert.equal(result.qwen_call.width, 864);
    assert.equal(result.qwen_call.height, 1120);
    assert.equal(result.qwen_call.seed, 111);
});

test('Binary-framed progressive voice PCM16: zero-copy framing, 1-byte split parsing, zero-tail, error frames, NDJSON fallback & createVoiceAudio integration', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { readVoiceResponse, createVoiceAudio } = await import('../web/js/voice-audio.js');
    const { installFakeAudioEnv } = await import('./lib/fixtures.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-bin-voice-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: path.join(tmp, 'worlds') };
    fs.mkdirSync(path.join(dirs.chats, 'Narrator'), { recursive: true });
    fs.mkdirSync(dirs.worlds, { recursive: true });

    // Build a deterministic 24kHz PCM16 WAV with distinct non-zero samples
    const totalFrames = 4800;
    const pcmAll = Buffer.alloc(totalFrames * 2);
    for (let i = 0; i < totalFrames; i++) {
        pcmAll.writeInt16LE(((i * 137) % 24000) - 12000, i * 2);
    }
    const fullWav = Buffer.concat([makePcmWav({ frames: totalFrames, fillByte: 0 }).subarray(0, 44), pcmAll]);
    const chunk1Bytes = pcmAll.subarray(0, 3200);
    const chunk2Bytes = pcmAll.subarray(3200, 6400);
    const tailBytesExpected = pcmAll.subarray(6400);

    let mode = 'normal'; // 'normal' | 'zero-tail' | 'mid-error'
    const fakeWorker = {
        available: () => true,
        idleForPreview: () => true,
        pause: () => {},
        close: () => {},
        async render(job, _sig, piece) {
            if (!job.audio) return makePcmWav({ frames: 3000, fillByte: 0x22 });
            if (piece) {
                if (mode === 'zero-tail') {
                    const copy = Buffer.from(pcmAll);
                    piece(copy);
                    copy.fill(0); // Simulate worker.mjs zeroing buffer synchronously right after piece()!
                } else {
                    const c1 = Buffer.from(chunk1Bytes);
                    piece(c1);
                    c1.fill(0); // Must NOT corrupt bytes already written to binary stream!
                    if (mode === 'mid-error') {
                        const { SpeechError } = await import('../server/relay/voice/presets.mjs');
                        throw new SpeechError('worker_audio');
                    }
                    const c2 = Buffer.from(chunk2Bytes);
                    piece(c2);
                    c2.fill(0);
                }
            }
            return Buffer.from(fullWav);
        },
    };

    const memory = createMemoryStore();
    const relay = createVoiceRelay({
        memory,
        userKey: () => 'u-bin',
        worker: fakeWorker,
        catalog: () => [],
        infer: async () => null,
        cast: async () => null,
        replayFree: () => 2 * 1024 ** 3,
    });
    t.after(() => relay.close());

    const tryStory = memory.create('u-bin', {
        file: 'Depart Try bin-pcm',
        avatar: 'Narrator.png',
        book: 'Chat Book Depart Try bin-pcm',
        isolated: true,
    });
    const integrity = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const mes = 'The harbour fog rolls over the wet stone quay while distant bells ring out.';
    memory.saveChat('u-bin', tryStory, [
        { chat_metadata: { integrity, book: tryStory.book, depart: { tryId: tryStory.id, isolate: true } } },
        { is_user: false, is_system: false, mes },
    ]);
    memory.putBook('u-bin', tryStory, tryStory.book, { entries: {} });

    const invokeHandle = async (body) => {
        const headers = new Map();
        const written = [];
        let statusCode = 200;
        const res = Object.assign(new EventEmitter(), {
            headersSent: false,
            writableFinished: false,
            set(k, v) {
                if (typeof k === 'object') {
                    for (const [hk, hv] of Object.entries(k)) headers.set(hk.toLowerCase(), hv);
                } else {
                    headers.set(String(k).toLowerCase(), v);
                }
            },
            status(code) { statusCode = code; return this; },
            write(chunk, cb) {
                this.headersSent = true;
                // Copy chunk snapshot at write time to mimic socket flush after synchronous return
                written.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk), 'utf8'));
                if (typeof cb === 'function') setImmediate(cb);
                return true;
            },
            end(chunk) {
                this.headersSent = true;
                if (chunk !== undefined) written.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk), 'utf8'));
                this.writableFinished = true;
                this.emit('finish');
            },
            json(obj) {
                headers.set('content-type', 'application/json');
                this.end(JSON.stringify(obj));
            },
        });
        const req = {
            user: { directories: dirs },
            body: { avatar: 'Narrator.png', file: tryStory.file, tryId: tryStory.id, integrity, ...body },
        };
        await relay.handle(req, res);
        return { statusCode, headers, body: Buffer.concat(written) };
    };

    const mkChunkedResponse = (rawBytes, contentType, chunkSizes = [1, 2, 1, 3, 7, 13, 64]) => {
        let pos = 0, idx = 0;
        return new Response(new ReadableStream({
            pull(ctrl) {
                if (pos >= rawBytes.length) { ctrl.close(); return; }
                const step = chunkSizes[idx++ % chunkSizes.length];
                ctrl.enqueue(new Uint8Array(rawBytes.subarray(pos, Math.min(rawBytes.length, pos + step))));
                pos += step;
            },
        }), { status: 200, headers: { 'Content-Type': contentType } });
    };

    // 1. Binary progressive stream with adversarial 1-byte / 3-byte frame header splits
    const planRes = await invokeHandle({ action: 'plan', mode: 'full', index: 0, expected: mes });
    const plan = JSON.parse(planRes.body.toString('utf8'));
    const binRes = await invokeHandle({ action: 'speak', token: plan.token, part: 0, progressive: 'binary' });
    assert.equal(binRes.statusCode, 200);
    assert.equal(binRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(binRes.headers.get('x-depart-voice-format'), 'pcm16-framed-v1');
    assert.ok(binRes.body.length < pcmAll.length + 128, 'Binary stream must avoid ~33% Base64 overhead');

    const pushed = [];
    const parsedBin = await readVoiceResponse(mkChunkedResponse(binRes.body, 'application/octet-stream'), async (chunk) => {
        assert.ok(chunk instanceof Uint8Array);
        pushed.push(Buffer.from(chunk));
    });
    assert.equal(pushed.length, 2);
    assert.deepEqual(pushed[0], chunk1Bytes, 'Chunk 1 PCM must survive worker.mjs synchronous pcm.fill(0)');
    assert.deepEqual(pushed[1], chunk2Bytes, 'Chunk 2 PCM must match bit-for-bit');
    assert.ok(parsedBin.tail instanceof Uint8Array);
    assert.deepEqual(Buffer.from(parsedBin.tail), tailBytesExpected, 'Raw binary tail must match exact remaining WAV bytes');

    // 2. Cache hit with progressive: 'binary' returns standard JSON WAV
    const hitRes = await invokeHandle({ action: 'speak', token: plan.token, part: 0, progressive: 'binary' });
    assert.equal(hitRes.headers.get('content-type'), 'application/json');
    const hitJson = JSON.parse(hitRes.body.toString('utf8'));
    assert.equal(hitJson.cached, true);
    assert.ok(typeof hitJson.wav === 'string' && hitJson.wav.length > 0);

    // 3. Zero-tail binary stream (wav.length === 44 + sent) resolves cleanly with empty Uint8Array tail
    mode = 'zero-tail';
    const mes2 = 'Another storm front gathers swiftly across the northern breakwater tonight.';
    memory.saveChat('u-bin', tryStory, [
        { chat_metadata: { integrity, book: tryStory.book, depart: { tryId: tryStory.id, isolate: true } } },
        { is_user: false, is_system: false, mes: mes2 },
    ]);
    const plan2 = JSON.parse((await invokeHandle({ action: 'plan', mode: 'full', index: 0, expected: mes2 })).body.toString('utf8'));
    const zeroTailRes = await invokeHandle({ action: 'speak', token: plan2.token, part: 0, progressive: 'binary' });
    const zeroPushed = [];
    const parsedZero = await readVoiceResponse(mkChunkedResponse(zeroTailRes.body, 'application/octet-stream', [2, 5, 19]), async (c) => {
        zeroPushed.push(Buffer.from(c));
    });
    assert.equal(zeroPushed.length, 1);
    assert.deepEqual(zeroPushed[0], pcmAll);
    assert.ok(parsedZero.tail instanceof Uint8Array && parsedZero.tail.byteLength === 0);

    // 4. Mid-stream error frame (0x04) after headersSent throws voiceFailure(code)
    mode = 'mid-error';
    const mes3 = 'Thunder cracks across the granite harbour wall as rain sweeps down.';
    memory.saveChat('u-bin', tryStory, [
        { chat_metadata: { integrity, book: tryStory.book, depart: { tryId: tryStory.id, isolate: true } } },
        { is_user: false, is_system: false, mes: mes3 },
    ]);
    const plan3 = JSON.parse((await invokeHandle({ action: 'plan', mode: 'full', index: 0, expected: mes3 })).body.toString('utf8'));
    const errRes = await invokeHandle({ action: 'speak', token: plan3.token, part: 0, progressive: 'binary' });
    await assert.rejects(
        () => readVoiceResponse(mkChunkedResponse(errRes.body, 'application/octet-stream'), async () => {}),
        (e) => e?.reason === 'worker_audio',
    );

    // 5. createVoiceAudio requests progressive: 'binary', decodes Uint8Array PCM + zero-tail cleanly
    const audioEnv = installFakeAudioEnv({ initialState: 'running', autoEndMs: 10, withAudioSession: false });
    try {
        let seenProgressive = null;
        const owner = { avatar: 'Narrator.png', file: 'S', tryId: '', integrity: 'i' };
        const audio = createVoiceAudio({
            current: () => owner,
            same: o => o === owner,
            message: () => ({ mes: 'Test progressive binary.' }),
            request: async (_o, fields, _sig, push) => {
                if (fields.action === 'plan') {
                    return { token: 't1', count: 1, hasPlayer: false, joins: [], parts: [{ kind: 'narrator', label: 'Narrator' }] };
                }
                seenProgressive = fields.progressive;
                await push(new Uint8Array(chunk1Bytes));
                return { tail: new Uint8Array(0) };
            },
        });
        await audio.read(0, true);
        assert.equal(seenProgressive, 'binary', 'createVoiceAudio must negotiate progressive: "binary"');
        assert.equal(audioEnv.playedBuffers.length, 1);
        assert.ok(audioEnv.playedBuffers[0].peak > 0.2, 'Uint8Array PCM16 must decode non-zero AudioBuffer samples');
    } finally {
        audioEnv.restore();
    }
});

test('Cooperative voice worker cancellation: Skip/Stop cancels between frames without SIGKILL or 1.7B model reload, plus worker.py cancel logic', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');
    const { silentRefWav } = await import('../server/relay/voice/presets.mjs');

    const validWav = silentRefWav();
    let spawns = 0, kills = 0;
    const seenCmds = [];
    let workerBehavior = 'cooperative'; // 'cooperative' | 'race-finish' | 'hung'

    const fakeLaunch = () => {
        spawns++;
        const proc = new EventEmitter();
        proc.stdout = new PassThrough();
        proc.stdin = new PassThrough();
        proc.pid = 88000 + spawns;
        proc.exitCode = null;
        proc.kill = () => { kills++; proc.exitCode = -9; };
        let pendingTimer = null;
        let currentJobId = null;
        let buf = '';
        proc.stdin.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const raw = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!raw) continue;
                const msg = JSON.parse(raw);
                seenCmds.push(msg);
                if (msg.cmd === 'cancel') {
                    if (workerBehavior === 'cooperative' && currentJobId === msg.job_id) {
                        clearTimeout(pendingTimer);
                        currentJobId = null;
                        setTimeout(() => proc.stdout.write(`cancelled ${msg.job_id}\n`), 10);
                    } else if (workerBehavior === 'race-finish' && currentJobId === msg.job_id) {
                        clearTimeout(pendingTimer);
                        currentJobId = null;
                        setTimeout(() => proc.stdout.write(`${validWav.toString('base64')}\n`), 10);
                    }
                    // 'hung' intentionally ignores cancel
                    continue;
                }
                currentJobId = msg.job_id;
                if (msg.prepare === 'base') {
                    pendingTimer = setTimeout(() => {
                        currentJobId = null;
                        proc.stdout.write('ready\n');
                    }, 500);
                    continue;
                }
                if (msg.slow) {
                    proc.stdout.write(`pcm ${Buffer.alloc(480, 0x11).toString('base64')}\n`);
                    pendingTimer = setTimeout(() => {
                        currentJobId = null;
                        proc.stdout.write(`${validWav.toString('base64')}\n`);
                    }, 500);
                } else {
                    setImmediate(() => {
                        currentJobId = null;
                        proc.stdout.write(`${validWav.toString('base64')}\n`);
                    });
                }
            }
        });
        setImmediate(() => proc.stdout.write('imported\n'));
        return proc;
    };

    const worker = createSpeechWorker(() => false, {
        backend: 'mlx', available: () => true, launch: fakeLaunch, cancelTimeoutMs: 80,
    });
    t.after(() => worker.close());

    // 1. Cooperative cancel on Skip/Stop rejects immediately and reuses the EXACT same warm worker (0 SIGKILLs!)
    const ac1 = new AbortController();
    let gotFirstPcm = false;
    const p1 = worker.render({ text: 'Long clip 1', seed: 1, slow: true, audio: validWav }, ac1.signal, () => {
        gotFirstPcm = true;
        ac1.abort(Object.assign(new Error('Skip'), { name: 'AbortError' }));
    });
    await assert.rejects(() => p1, { name: 'AbortError' });
    assert.equal(gotFirstPcm, true);
    assert.equal(kills, 0, 'Cooperative cancel must NOT SIGKILL warm MLX worker');
    assert.ok(seenCmds.some(c => c.cmd === 'cancel' && c.job_id === 1), 'Must send structured cancel command with job_id');

    const w2 = await worker.render({ text: 'Next line after skip', seed: 2 });
    assert.ok(Buffer.isBuffer(w2));
    assert.equal(spawns, 1, 'Next line must reuse the same warm MLX worker process');
    assert.equal(kills, 0);

    // 2. Race where job completes right after cancel was sent still drains cleanly without desyncing next job
    workerBehavior = 'race-finish';
    const ac3 = new AbortController();
    const p3 = worker.render({ text: 'Race clip', seed: 3, slow: true, audio: validWav }, ac3.signal, () => {
        ac3.abort(Object.assign(new Error('Skip'), { name: 'AbortError' }));
    });
    await assert.rejects(() => p3, { name: 'AbortError' });
    const w4 = await worker.render({ text: 'Post-race clip', seed: 4 });
    assert.ok(Buffer.isBuffer(w4));
    assert.equal(spawns, 1);
    assert.equal(kills, 0);

    // 3. Unresponsive worker falls back to SIGKILL after cancelTimeoutMs and recovers on next job
    workerBehavior = 'hung';
    const ac5 = new AbortController();
    const p5 = worker.render({ text: 'Hung clip', seed: 5, slow: true, audio: validWav }, ac5.signal, () => {
        ac5.abort(Object.assign(new Error('Stop'), { name: 'AbortError' }));
    });
    await assert.rejects(() => p5, { name: 'AbortError' });
    workerBehavior = 'cooperative';
    const w6 = await worker.render({ text: 'Recovered clip', seed: 6 });
    assert.ok(Buffer.isBuffer(w6));
    assert.equal(kills, 1, 'Unresponsive worker must escalate to SIGKILL after cancelTimeoutMs');
    assert.equal(spawns, 2, 'Queued job after SIGKILL fallback must spawn fresh worker');

    // 4. Aborting prepare:'base' warmup still unloads immediately to free VRAM for story generation
    const acPrep = new AbortController();
    const pPrep = worker.render({ prepare: 'base' }, acPrep.signal);
    await new Promise(r => setTimeout(r, 10));
    acPrep.abort(Object.assign(new Error('BeforeGen'), { name: 'AbortError' }));
    await assert.rejects(() => pPrep, { name: 'AbortError' });
    assert.equal(kills, 2, 'prepare:base abort must immediately SIGKILL to free VRAM');

    // 5. Real Python verification of worker.py stdin_reader + job_id cancel isolation + CancelledError unwinding
    const workerPyPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'relay', 'voice', 'worker.py');
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const pyCheck = JSON.parse(execFileSync(py, ['-B', '-c', `
import importlib.util, json, sys, types

# Stub heavy MLX/soundfile deps so we can test worker.py's exact cancel state machine & stream_audio unwinding
fake_mx = types.SimpleNamespace(clear_cache=lambda: None, eval=lambda *a: None, zeros=lambda *a: None,
    transpose=lambda x, *a: x, concatenate=lambda *a, **k: a[0], tile=lambda *a: None, array=lambda x: x,
    random=types.SimpleNamespace(seed=lambda s: None))
sys.modules["mlx"] = types.SimpleNamespace(core=fake_mx)
sys.modules["mlx.core"] = fake_mx
sys.modules["soundfile"] = types.SimpleNamespace()
sys.modules["numpy"] = types.SimpleNamespace(empty=lambda *a, **k: [], array=lambda x: x)
sys.modules["mlx_audio"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts.utils"] = types.SimpleNamespace(load_model=lambda p: None)
sys.modules["mlx_audio.tts.models"] = types.SimpleNamespace(qwen3_tts=types.SimpleNamespace())
sys.modules["transformers"] = types.SimpleNamespace(AutoTokenizer=object)

spec = importlib.util.spec_from_file_location("voice_worker", ${JSON.stringify(workerPyPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Test A: active job cancel sets event; late cancel for finished job does NOT bleed onto next job
mod._active_job_id = 5
mod._last_started_id = 5
mod._cancel_event.clear()
mod._handle_control({"cmd": "cancel", "job_id": 5})
active_cancelled = mod._cancel_event.is_set()

mod._active_job_id = 6
mod._last_started_id = 6
mod._cancel_event.clear()
mod._handle_control({"cmd": "cancel", "job_id": 5})  # stale cancel for job 5!
late_bled = mod._cancel_event.is_set()

# Test B: cancel arriving for queued future job 8 gets recorded in _cancelled_ids
mod._handle_control({"cmd": "cancel", "job_id": 8})
future_queued = 8 in mod._cancelled_ids

# Test C: stream_audio checks _cancel_event between frames and restores decoder + _generate_icl cleanly
reset_calls = [0]
class FakeDecoder:
    def reset_streaming_state(self):
        reset_calls[0] += 1
    def streaming_step(self, x):
        raise AssertionError("flush() must not run streaming_step when cancelled")

orig_decoder = FakeDecoder()
class FakeModule(dict):
    def __getattr__(self, key):
        try:
            return dict.__getitem__(self, key)
        except KeyError:
            raise AttributeError(key)
    def __setattr__(self, key, val):
        dict.__setitem__(self, key, val)
    def __delattr__(self, key):
        try:
            dict.__delitem__(self, key)
        except KeyError:
            raise AttributeError(key)

class FakeTokenizer(FakeModule):
    def decode(self, codes):
        return codes

class FakeModel(FakeModule):
    def _generate_icl(self, **kw): pass
    def generate(self, **kw):
        yield "frame1"
        mod._cancel_event.set()
        yield "frame2"

fake_tok = FakeTokenizer()
fake_tok.decoder = orig_decoder
mod.model = FakeModel()
mod.model.speech_tokenizer = fake_tok
mod._cancel_event.clear()
pushed = []
class FakeOpening:
    def push(self, f): pushed.append(f)

caught_cancel = False
try:
    mod.stream_audio(FakeOpening(), text="hi")
except mod.CancelledError:
    caught_cancel = True

print(json.dumps({
    "active_cancelled": active_cancelled,
    "late_bled": late_bled,
    "future_queued": future_queued,
    "caught_cancel": caught_cancel,
    "pushed": pushed,
    "decoder_restored": mod.model.speech_tokenizer.decoder is orig_decoder,
    "icl_restored": not dict.__contains__(mod.model, "_generate_icl"),
    "reset_calls": reset_calls[0],
}), file=mod.pipe)`], { encoding: 'utf8' }).trim());

    assert.equal(pyCheck.active_cancelled, true);
    assert.equal(pyCheck.late_bled, false, 'Late cancel for job 5 must NEVER bleed onto active job 6');
    assert.equal(pyCheck.future_queued, true);
    assert.equal(pyCheck.caught_cancel, true);
    assert.deepEqual(pyCheck.pushed, ['frame1']);
    assert.equal(pyCheck.decoder_restored, true, 'stream_audio must restore decoder on CancelledError');
    assert.equal(pyCheck.icl_restored, true, 'stream_audio must restore _generate_icl on CancelledError');
    assert.ok(pyCheck.reset_calls >= 1);
});

test('voice edge cases & LLM cast seam: speechContext blank lines, World Rules archetype role parser, apple extraTones hardening, and cast.mjs fallback', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { speechContext } = await import('../server/relay/voice/playback.mjs');
    const { parsePassage, startAttribution } = await import('../server/relay/voice/script.mjs');
    const { toneJobs, createToneClassifier } = await import('../server/relay/voice/apple.mjs');

    // 1. speechContext skips blank/whitespace-only lines & CRLF cleanly
    const messyJsonl = [
        '',
        JSON.stringify({ chat_metadata: { integrity: 'i-blank' } }),
        '   ',
        JSON.stringify({ is_user: false, mes: 'First passage.' }),
        '\t',
        JSON.stringify({ is_user: false, mes: 'Second passage.' }),
        '',
    ].join('\r\n');
    const allLines = speechContext(messyJsonl);
    assert.equal(allLines.length, 3);
    assert.equal(allLines[1].mes, 'First passage.');
    const slice = speechContext(messyJsonl, 1);
    assert.equal(slice[2].mes, 'Second passage.');
    assert.deepEqual(speechContext('   \n\n  '), []);

    // 2. script.mjs role parser honors active World Rules archetypes (including capturing groups!) in continueSpeaker & linkSpeech
    const spriteRules = {
        enabled: true,
        voiceArchetypes: {
            enabled: true,
            archetypes: [{ id: 'frost-sprite', nounPattern: '(frost )?sprite', thirdPersonSpeech: false }],
        },
    };
    const passageText = '"Wait by the lantern," the frost sprite whispered. "Do not step on the ice."';
    const parts = parsePassage(passageText, spriteRules);
    const attr = startAttribution(parts, {
        rows: [], defaults: [], player: false, scene: { prior: new Map() }, worldRules: spriteRules,
    });
    const quotes = attr.spans.filter(s => s.dialogue);
    assert.equal(quotes.length, 2);
    assert.equal(quotes[0].speaker, 'frost sprite');
    assert.equal(quotes[1].speaker, 'frost sprite', 'continueSpeaker/linkSpeech must use active World Rules role parser, not hardcoded defaults');
    // Without World Rules, frost sprite must stay unrecognized
    const plainAttr = startAttribution(parsePassage(passageText, null), {
        rows: [], defaults: [], player: false, scene: { prior: new Map() }, worldRules: null,
    });
    assert.equal(plainAttr.spans.filter(s => s.dialogue)[1].speaker, '');

    // 3. apple.mjs sanitizes extraTones & never SIGKILLs voice-tone on unexpected tone labels
    const chat = [
        { chat_metadata: {} },
        { is_user: false, mes: 'Elena laughs softly. "You cannot be serious."' },
        { is_user: false, mes: '"Watch me," Elena replies. "Try again," Elena adds.' },
    ];
    const spans = [
        { dialogue: true, speaker: 'spk-elena', text: 'Watch me,' },
        { dialogue: true, speaker: 'spk-elena', text: 'Try again,' },
    ];
    const chunks = [
        { text: 'Watch me,', speaker: 'spk-elena' },
        { text: 'Try again,', speaker: 'spk-elena' },
    ];
    const expressive = new Map([['spk-elena', 'Elena']]);
    const jobs = toneJobs(chat, 1, spans, chunks, spans, expressive, null, {
        presetRoles: { Elena: 'Elena' },
        directors: {
            Elena: {
                instructions: '  Keep tone sharp.  ',
                extraTones: [' Playful ', 'sarcastic', 42, '', 'FLIRTY', 'playful'],
            },
        },
    });
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs[0].extraTones, ['playful', 'flirty'], 'toneJobs must strip unknown/invalid extraTones and normalize valid styles');

    let toneKills = 0;
    let sentPayload = null;
    const toneLifetime = new AbortController();
    t.after(() => toneLifetime.abort());
    const classify = createToneClassifier(toneLifetime.signal, '/fake/tts', {
        platform: 'darwin',
        exists: () => true,
        launch: () => {
            const proc = new EventEmitter();
            proc.stdout = new PassThrough();
            proc.stdin = new PassThrough();
            proc.pid = 77701;
            proc.exitCode = null;
            proc.kill = () => { toneKills++; proc.exitCode = -9; };
            proc.stdin.on('data', (d) => {
                sentPayload = JSON.parse(d.toString('utf8').trim());
                // Emit an unexpected benign label on line 1 and a valid label on line 2!
                setImmediate(() => proc.stdout.write('sarcastic\nplayful\n'));
            });
            return proc;
        },
    });
    const accepted = [];
    await new Promise((resolve) => {
        classify(
            [
                { part: 0, speaker: 'Elena', context: 'Elena grins.', words: 'Watch me.', extraTones: ['sarcastic', 'PLAYFUL'] },
                { part: 1, speaker: 'Elena', context: 'Elena grins.', words: 'Try again.', extraTones: ['playful'] },
            ],
            (part, val) => {
                accepted.push([part, val]);
                if (accepted.length === 2) resolve();
            },
            new AbortController().signal,
        );
    });
    assert.deepEqual(sentPayload[0].extraTones, ['playful'], 'createToneClassifier must filter unexpected extraTones before writing stdin');
    assert.deepEqual(accepted, [[0, 'normal'], [1, 'playful']], 'Unexpected single-word output must degrade to normal without killing voice-tone');
    assert.equal(toneKills, 0, 'voice-tone must NOT be SIGKILLed on unexpected tone label');

    // 4. voice/index.mjs wires cast.mjs LLM fallback when Apple voice-cast is absent, while keeping Tries 100% isolated
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-cast-seam-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(path.join(worldsDir, 'BookCast.json'), JSON.stringify({
        entries: {
            0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Navigator.' },
            1: { uid: 1, comment: 'Marcus', depart_type: 'character', key: ['Marcus'], content: 'Watchman.' },
        },
    }));
    const savedMes = 'Elena and Marcus stand on the pier.\n\n"Did you hear that?"\n\n"Only the tide."';
    const savedFile = path.join(chatsDir, 'CastStory.jsonl');
    fs.writeFileSync(savedFile, [
        { chat_metadata: { integrity: 'int-cast-1', book: 'BookCast', depart: { title: 'CastStory' } } },
        { is_user: false, is_system: false, mes: savedMes },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    let engineCalls = 0;
    const fakeEngine = {
        backend: 'koboldcpp',
        busy: false,
        modelName: async () => 'Qwen3-32B',
        modelProps: async () => ({ chat_template: '<|im_start|>{{content}}<|im_end|>' }),
        async complete({ body }) {
            engineCalls++;
            assert.ok(typeof body.grammar === 'string' && body.grammar.includes('Elena'), 'cast.mjs must send dynamic candidates GBNF grammar');
            return new Response(JSON.stringify({ choices: [{ text: '{"1":"Elena","2":"Marcus"}' }] }), { status: 200 });
        },
    };
    const memory = createMemoryStore();
    const relay = createVoiceRelay({
        memory,
        userKey: () => 'u-cast',
        engine: fakeEngine,
        tts: { root: path.join(tmp, 'no-apple-binary') },
        worker: { available: () => true, idleForPreview: () => true, render: async () => makePcmWav({ frames: 2400 }), pause() {}, close() {} },
        catalog: () => [],
    });
    t.after(() => relay.close());

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const st = await relay.dispatch({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'CastStory', tryId: '', integrity: 'int-cast-1', action: 'settings' },
    });
    assert.equal(st.capabilities.cast, 'llm', 'When Apple voice-cast is absent and engine.complete exists, cast capability reports llm');

    const planned = await relay.dispatch({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'CastStory', tryId: '', integrity: 'int-cast-1', action: 'plan', mode: 'dialogue', index: 0, expected: savedMes },
    });
    assert.equal(engineCalls, 1, 'Saved story unresolved quotes should invoke LLM fallback caster once');
    assert.deepEqual(planned.parts.map(p => p.label), ['Elena', 'Marcus']);

    // Try MUST NEVER invoke LLM caster even when Apple voice-cast is absent
    const tryStory = memory.create('u-cast', {
        file: 'Depart Try cast-iso',
        avatar: 'Narrator.png',
        book: 'Chat Book Depart Try cast-iso',
        isolated: true,
    });
    memory.saveChat('u-cast', tryStory, [
        { chat_metadata: { integrity: 'int-try-cast', book: tryStory.book, depart: { tryId: tryStory.id, isolate: true } } },
        { is_user: false, is_system: false, mes: savedMes },
    ]);
    memory.putBook('u-cast', tryStory, tryStory.book, { entries: {} });
    await relay.dispatch({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: tryStory.file, tryId: tryStory.id, integrity: 'int-try-cast', action: 'plan', mode: 'dialogue', index: 0, expected: savedMes },
    });
    assert.equal(engineCalls, 1, 'Try must NEVER call LLM voice caster');
});

test('Wave 2 Pillar 5 regressions (voiceHint fingerprint, StoryVoices.listen attached, data-before-fmt WAV, scoped vs Try cancelMatching)', async () => {
    const { createVoiceAhead } = await import('../server/relay/voice/cache.mjs');
    const { StoryVoices } = await import('../server/relay/voice/session.mjs');
    const { normalizeAudioTo24kWav } = await import('../server/relay/voice/presets.mjs');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');

    // 1. voiceHint is part of cache fingerprint (different voiceHint misses) and createVoiceAhead forwards tenant tags
    const seenStaged = [];
    const sampleAudio = makePcmWav({ frames: 1200 });
    const ahead = createVoiceAhead({
        idleForPreview: () => true,
        render: async (job) => { seenStaged.push(job); return Buffer.from(sampleAudio); },
    });
    const owner = { user: 'alice', tryId: 'try-1', key: 'story-a', lifetime: new AbortController() };
    const turn = { id: 'turn-1', abort: new AbortController() };
    const baseJob = { audio: sampleAudio, text: 'Look ahead.', seed: 1, transcript: '', performance: null, voiceHint: 'alloy' };
    ahead.stage(owner, turn, 'st-1', baseJob, false);
    assert.equal(seenStaged.length, 1);
    assert.equal(seenStaged[0]._user, 'alice');
    assert.equal(seenStaged[0]._tryId, 'try-1');
    assert.equal(seenStaged[0]._ctxKey, 'story-a');
    const takeSig = new AbortController().signal;
    assert.equal(await ahead.take(owner, 'turn-1', 'st-1', { ...baseJob, voiceHint: 'onyx' }, takeSig), null, 'different voiceHint must not hit cached look-ahead audio');
    ahead.stage(owner, turn, 'st-1', baseJob, false);
    assert.ok(await ahead.take(owner, 'turn-1', 'st-1', baseJob, takeSig), 'matching voiceHint must hit cached look-ahead audio');

    // 2. StoryVoices.listen() marks saved card voices with attached: true
    const sv = new StoryVoices({
        render: async () => makePcmWav({ frames: 1200 }),
        card: {
            read: () => ({ id: 'card-1', referenceHash: 'abc', recipe: { version: 2, accent: 'neutral' }, audio: makePcmWav({ frames: 1200 }) }),
            write: () => {},
            remove: () => {},
            clear: () => {},
        },
    });
    const listened = sv.listen(sv.speakerId('Lyra'));
    assert.equal(listened?.attached, true, 'StoryVoices.listen() must return attached: true for saved card voices');
    let detached = false;
    const svDet = new StoryVoices({
        render: async () => makePcmWav({ frames: 1200 }),
        card: {
            read: () => (detached ? null : { id: 'card-1', recipe: { version: 2, accent: 'neutral', pronunciation: 'LEE-rah' }, audio: makePcmWav({ frames: 1200 }) }),
            publish: () => { detached = true; return true; },
        },
    });
    const lyraId = svDet.speakerId('Lyra');
    const prevSample = await svDet.preview(lyraId, async () => voiceFields(null, ''), 'LEE-rah');
    svDet.attach(lyraId, prevSample.ticket, { book: 'B', key: 'k1', uid: 0, revision: 'r1' });
    detached = false;
    svDet.detach(lyraId, { book: 'B', key: 'k1', uid: 0, revision: 'r1' });
    assert.equal(svDet.info(lyraId).pronunciation, 'LEE-rah', 'detach retains remembered recipe pronunciation');

    // 3. normalizeAudioTo24kWav handles WAV files where the data chunk precedes fmt
    const pcmData = Buffer.alloc(4800, 0x01);
    const dataChunk = Buffer.concat([Buffer.from('data'), Buffer.alloc(4), pcmData]);
    dataChunk.writeUInt32LE(pcmData.length, 4);
    const fmtBody = Buffer.alloc(16);
    fmtBody.writeUInt16LE(1, 0); // PCM
    fmtBody.writeUInt16LE(1, 2); // mono
    fmtBody.writeUInt32LE(24000, 4); // sample rate
    fmtBody.writeUInt32LE(48000, 8); // byte rate
    fmtBody.writeUInt16LE(2, 12); // block align
    fmtBody.writeUInt16LE(16, 14); // bits per sample
    const fmtChunk = Buffer.concat([Buffer.from('fmt '), Buffer.alloc(4), fmtBody]);
    fmtChunk.writeUInt32LE(fmtBody.length, 4);
    const riffBody = Buffer.concat([Buffer.from('WAVE'), dataChunk, fmtChunk]);
    const riffHdr = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4)]);
    riffHdr.writeUInt32LE(riffBody.length, 4);
    const reversedWav = Buffer.concat([riffHdr, riffBody]);
    const normWav = normalizeAudioTo24kWav(reversedWav);
    assert.equal(normWav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(normWav.readUInt32LE(24), 24000);

    // 4. Non-Try scoped cancelMatching({ user, ctxKey }) does NOT SIGKILL draining worker, while forceUnload / Try DOES
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    let kills = 0;
    const w = createSpeechWorker(() => false, {
        backend: 'mlx',
        available: () => true,
        cancelTimeoutMs: 10_000,
        launch: () => {
            const c = new EventEmitter();
            c.stdin = new PassThrough();
            c.stdout = new PassThrough();
            c.pid = 77002;
            c.exitCode = null;
            c.kill = () => { kills++; c.exitCode = -9; };
            setImmediate(() => c.stdout.write('imported\n'));
            return c;
        },
    });
    const ac1 = new AbortController();
    const p1 = w.render({ text: 'Normal story', audio: makePcmWav({ frames: 1200 }), _user: 'alice', _ctxKey: 'story-1' }, ac1.signal);
    await new Promise(r => setTimeout(r, 30));
    ac1.abort();
    await assert.rejects(() => p1);
    w.cancelMatching({ user: 'alice', ctxKey: 'story-1' });
    assert.equal(kills, 0, 'non-Try scoped cancelMatching({ user, ctxKey }) must NOT SIGKILL draining shared worker');
    w.cancelMatching({ user: 'alice', ctxKey: 'story-1', forceUnload: true });
    assert.equal(kills, 1, 'forceUnload cancelMatching must immediately unload matching draining worker');
    w.close();
});

test('Round 2 Track C server regressions: Voice Studio early worker.available() guard before LLM design() and bare SillyTavern .jsonl rename depart.title', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-r2-voice-chat-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. studio.mjs: preview / recreate / preset throw voice_missing BEFORE calling LLM design() when worker.available() is false
    const dirs = {
        root: path.join(tmp, 'u1'),
        chats: path.join(tmp, 'u1', 'chats'),
        worlds: path.join(tmp, 'u1', 'worlds'),
    };
    fs.mkdirSync(path.join(dirs.chats, 'Narrator'), { recursive: true });
    fs.mkdirSync(dirs.worlds, { recursive: true });
    const integrity = '22222222-3333-4444-8555-666666666666';
    fs.writeFileSync(path.join(dirs.worlds, 'Book1.json'), JSON.stringify({
        entries: { 0: { uid: 0, comment: 'Clara', depart_type: 'character', key: ['Clara'], content: 'Harbourmaster.' } },
    }));
    fs.writeFileSync(
        path.join(dirs.chats, 'Narrator', 'Saved1.jsonl'),
        `${JSON.stringify({ chat_metadata: { integrity, book: 'Book1', depart: { title: 'Saved1' } } })}\n${JSON.stringify({ is_user: false, mes: '"Hello," Clara said.' })}\n`,
    );

    let inferCalls = 0;
    const presetWav = makePcmWav({ frames: 1200 });
    const voices = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'default-user',
        worker: {
            available: () => false,
            render: async () => { throw new Error('worker.render must not be reached'); },
            pause: () => {},
            close: () => {},
            idleForPreview: () => true,
        },
        catalog: () => [{ id: 'clara-ref', forPlayer: false, pronunciation: 'KLAH-rah', read: () => presetWav }],
        infer: async () => { inferCalls++; return { accent: 'Scottish' }; },
        cast: async () => null,
        classify: () => {},
    });
    t.after(() => voices.close());

    const cardRef = { book: 'Book1', uid: 0, name: 'Clara' };
    const req = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'Saved1', tryId: '', integrity, books: ['Book1'], ...body },
    });
    const info = await voices.dispatch(req({ action: 'info', card: cardRef }));
    assert.equal(info.available, false);

    for (const payload of [
        { action: 'preview', card: cardRef, directions: 'Warm Scottish harbourmaster' },
        { action: 'recreate', card: cardRef },
        { action: 'preset', card: cardRef, preset: 'clara-ref' },
    ]) {
        await assert.rejects(
            () => voices.dispatch(req(payload)),
            (err) => err?.code === 'voice_missing',
            `${payload.action} must reject immediately with SpeechError('voice_missing') when worker is unavailable`,
        );
    }
    assert.equal(inferCalls, 0, 'Unconfigured Voice Studio actions must never invoke LLM design() inference');

    // 2. chats-routes.mjs: renaming a bare imported SillyTavern .jsonl (missing chat_metadata.depart) stores punctuated depart.title
    const dataRoot = path.join(tmp, 'srv-data');
    const modelsDir = path.join(tmp, 'srv-models');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });
    const srv = await createDepartServer({ port: 0, dataRoot, modelsDir, disableRelay: true, disableTidy: true, log: () => {} });
    const port = await srv.listen();
    t.after(() => srv.close());
    const base = `http://127.0.0.1:${port}`;
    const postJson = async (p, body) => {
        const r = await fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, data: await r.json() };
    };

    const bareStJsonl = [
        JSON.stringify({ user_name: 'You', character_name: 'Depart Narrator', chat_metadata: { note_depth: 4 } }),
        JSON.stringify({ name: 'Depart Narrator', is_user: false, mes: 'Fog rolls across the quay.' }),
    ].join('\n');
    const imp = await postJson('/api/import/story', {
        avatar_url: 'Depart Narrator.png',
        file_name: 'Harbor Act I & Cove',
        content: bareStJsonl,
    });
    assert.equal(imp.status, 200);

    // Punctuation-only rename keeps the same sanitized disk filename ('Harbor Act I & Cove') while storing displayTitle in chat_metadata.depart.title
    const ren = await postJson('/api/chats/rename', {
        avatar_url: 'Depart Narrator.png',
        original_file: 'Harbor Act I & Cove',
        renamed_file: 'Harbor: "Act I" & Cove?',
    });
    assert.equal(ren.status, 200);
    assert.equal(ren.data.sanitizedFileName, 'Harbor Act I & Cove');

    const loaded = await postJson('/api/chats/get', { avatar_url: 'Depart Narrator.png', file: 'Harbor Act I & Cove' });
    assert.equal(loaded.status, 200);
    assert.equal(loaded.data[0]?.chat_metadata?.depart?.title, 'Harbor: "Act I" & Cove?');
    assert.equal(loaded.data[0]?.chat_metadata?.note_depth, 4, 'Existing SillyTavern chat_metadata fields must be preserved');

    const stories = await (await fetch(`${base}/api/stories`)).json();
    const entry = stories.stories.find(s => s.file === 'Harbor Act I & Cove');
    assert.equal(entry?.title, 'Harbor: "Act I" & Cove?', 'StoryCatalog must index newly initialized depart.title immediately');
});

test('portrait upload security & photo-only painter loras: /api/images/upload validates magic bytes, blocks Try/traversal, and painter.py supports ref_always photo-only entries', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-portrait-up-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dataRoot = path.join(tmp, 'data');
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });
    const srv = await createDepartServer({ port: 0, dataRoot, modelsDir, disableRelay: true, disableTidy: true, log: () => {} });
    const port = await srv.listen();
    t.after(() => srv.close());
    const base = `http://127.0.0.1:${port}`;
    const postJson = async (p, body, headers = {}) => {
        const r = await fetch(`${base}${p}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
        return { status: r.status, data: await r.json() };
    };

    // Valid minimal PNG, JPEG, and WebP headers (>= 12 bytes)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

    // 1. Valid PNG upload succeeds with 0o600 permissions under user/images/<char>/depart-upload-*.png
    const upPng = await postJson('/api/images/upload', {
        character: 'Depart Narrator.png',
        data: `data:image/png;base64,${pngBytes.toString('base64')}`,
    });
    assert.equal(upPng.status, 200);
    assert.match(upPng.data.url, /^user\/images\/Depart Narrator\/depart-upload-[\w-]+\.png$/);
    const savedDisk = path.join(dataRoot, 'default-user', ...upPng.data.url.split('/'));
    assert.equal(fs.existsSync(savedDisk), true);

    // 2. Valid WebP upload succeeds & traversal folder names are safely sanitized
    const upWebp = await postJson('/api/images/upload', {
        character: '../../evil',
        data: `data:image/webp;base64,${webpBytes.toString('base64')}`,
    });
    assert.equal(upWebp.status, 200);
    assert.match(upWebp.data.url, /^user\/images\/[^/]+\/depart-upload-[\w-]+\.webp$/);
    assert.equal(upWebp.data.url.includes('..'), false);

    // 3. Rejects SVG data URLs, disguised non-image bytes, and Try-header writes
    const upSvg = await postJson('/api/images/upload', {
        character: 'Depart',
        data: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64')}`,
    });
    assert.equal(upSvg.status, 400);

    const upSpoof = await postJson('/api/images/upload', {
        character: 'Depart',
        data: `data:image/png;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`,
    });
    assert.equal(upSpoof.status, 400);

    const upTry = await postJson('/api/images/upload', {
        character: 'Depart',
        data: `data:image/png;base64,${pngBytes.toString('base64')}`,
    }, { 'X-Depart-Try': '1' });
    assert.equal(upTry.status, 409, 'Try header must fail closed on /api/images/upload');

    // 4. painter.py supports photo-only character rules (ref_always: true + ref, no .safetensors path) and webp [ref: ...] tags
    const { execFileSync } = await import('node:child_process');
    const painterDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'server', 'relay');
    const fakeModelDir = path.join(tmp, 'zimage', 'mflux-4bit');
    fs.mkdirSync(fakeModelDir, { recursive: true });
    const baseRef = path.join(tmp, 'zimage', 'mira-base.jpg');
    const smileRef = path.join(tmp, 'zimage', 'mira-smile.jpg');
    fs.writeFileSync(baseRef, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    fs.writeFileSync(smileRef, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    fs.writeFileSync(path.join(tmp, 'zimage', 'photo-only.json'), JSON.stringify([
        { trigger: 'Mira', name: 'Mira', ref: baseRef, ref_smiling: smileRef, ref_always: true, is: 'the brass-goggled mechanic' },
    ]));
    const pyOut = execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(painterDir)})
import painter
prof = painter.compile_painter_profile({
    "lorasFile": "photo-only.json",
    "poseStates": [{"id": "smiling", "altRefKey": "ref_smiling", "matchPattern": r"\\bsmil\\w*\\b"}],
})
rules = painter.lora_rules(${JSON.stringify(fakeModelDir)}, prof)
item = painter.prepare_item({"id": "p1", "prompt": "Mira smiles warmly by the workbench. [ref: Bram = user/images/N/bram.webp]", "refs": True, "ref_images": {}}, rules, True, prof, max_refs=6)
no_ref_item = painter.prepare_item({"id": "p2", "prompt": "Mira stands alone.", "refs": False}, rules, True, prof, max_refs=6)
print(json.dumps({
    "ruleCount": len(rules),
    "refPaths": [r["ref"] for r in item["_refs"]],
    "altPose": [r.get("_alt_pose") for r in item["_refs"]],
    "lorasWithoutPath": list(no_ref_item["_loras"]),
    "webpTagFound": bool(painter.REF_TAG.search("[ref: Bram = user/images/N/bram.webp]")),
}))
`], { encoding: 'utf8' });
    const parsed = JSON.parse(pyOut.trim());
    assert.equal(parsed.ruleCount, 1, 'photo-only ref_always entry without .safetensors path must load');
    assert.deepEqual(parsed.refPaths, [smileRef], 'photo-only character must switch to ref_smiling per matchPattern');
    assert.deepEqual(parsed.altPose, ['smiling']);
    assert.deepEqual(parsed.lorasWithoutPath, [], 'photo-only character without path must not throw in plan_loras');
    assert.equal(parsed.webpTagFound, true, 'REF_TAG must accept .webp reference portraits');

    // 5. Static genericLookStripPattern boilerplate mentioning a character ("every sprite looks like Mira ... drooping nose")
    //    must NEVER bleed into _character_contexts() and falsely force a worried/down pose on a calm or alert character.
    const worriedRef = path.join(tmp, 'zimage', 'mira-worried.jpg');
    fs.writeFileSync(worriedRef, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    fs.writeFileSync(path.join(tmp, 'zimage', 'photo-only.json'), JSON.stringify([
        { trigger: 'Mira', name: 'Mira', ref: baseRef, ref_scared: worriedRef, ref_smiling: smileRef, ref_always: true, is: 'the brass-goggled mechanic' },
    ]));
    const boilerOut = execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(painterDir)})
import painter
prof = painter.compile_painter_profile({
    "lorasFile": "photo-only.json",
    "genericLookStripPattern": r"every sprite looks like Mira[^.\\[\\n]*?not humans",
    "poseStates": [
        {"id": "down", "altRefKey": "ref_scared", "matchPattern": r"\\bears?\\b[^.;]{0,45}?\\bdroop\\w*\\b"},
    ],
})
rules = painter.lora_rules(${JSON.stringify(fakeModelDir)}, prof)
p = "Mira stands calmly by the hearth with alert ears. every sprite looks like Mira: enormous ears and a drooping nose; not humans."
item = painter.prepare_item({"id": "p3", "prompt": p, "refs": True, "ref_images": {}}, rules, True, prof, max_refs=6)
print(json.dumps({"refPaths": [r["ref"] for r in item["_refs"]], "altPose": [r.get("_alt_pose") for r in item["_refs"]]}))
`], { encoding: 'utf8' });
    const boilerParsed = JSON.parse(boilerOut.trim());
    assert.deepEqual(boilerParsed.refPaths, [baseRef], 'genericLookStripPattern boilerplate must NOT trip worried pose on calm Mira');
    assert.deepEqual(boilerParsed.altPose, [null]);
});

test('voice worker ICL boundary continuity & speaker-identity drift guard (non-streaming, streaming, best-of fallback & cancel)', async () => {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const workerPyPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'relay', 'voice', 'worker.py');
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const pyCheck = JSON.parse(execFileSync(py, ['-B', '-c', `
import array, base64, importlib.util, io, json, math, struct, sys, types

# Minimal stdlib-only numpy/soundfile/mlx stubs so the test runs everywhere without a venv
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
    def __mul__(self, other):
        if isinstance(other, (list, Arr)):
            return Arr(a * b for a, b in zip(self, other))
        return Arr(a * other for a in self)
    __rmul__ = __mul__
    def __truediv__(self, other):
        return Arr(a / other for a in self)

def _arr(x, dtype=None):
    return Arr(x) if isinstance(x, (list, tuple, Arr)) else Arr([x])

def _frombuffer(buf, dtype=None, offset=0):
    a = array.array("h")
    a.frombytes(bytes(buf[offset:]))
    return Arr(a)

fake_np = types.SimpleNamespace(
    float32=float,
    int16=int,
    frombuffer=_frombuffer,
    array=_arr,
    asarray=_arr,
    empty=lambda n, dtype=None: Arr([0.0] * n),
    zeros=lambda n, dtype=None: Arr([0.0] * n),
    pad=lambda x, pad_width: Arr([0.0] * pad_width[0] + list(x) + [0.0] * pad_width[1]),
    concatenate=lambda parts: Arr(v for p in parts for v in p),
    linspace=lambda a, b, n: Arr([a + (b - a) * (i / max(1, n - 1)) for i in range(n)]),
    max=lambda x: max(x) if len(x) else 0.0,
    abs=lambda x: Arr(abs(v) for v in x) if isinstance(x, (list, Arr)) else abs(x),
    isfinite=lambda x: Arr(math.isfinite(v) for v in x) if isinstance(x, (list, Arr)) else math.isfinite(x),
    dot=lambda a, b: sum(x * y for x, y in zip(a, b)),
    linalg=types.SimpleNamespace(norm=lambda a: math.sqrt(sum(v * v for v in a))),
    flatnonzero=lambda x: [],
)
seeds_seen = []
fake_mx = types.SimpleNamespace(
    float32="float32",
    clear_cache=lambda: None,
    eval=lambda *a: None,
    zeros=lambda *a: types.SimpleNamespace(shape=(1, 3, 1)),
    transpose=lambda x, *a: x,
    concatenate=lambda parts, **k: parts[0],
    tile=lambda *a: None,
    array=lambda x: x,
    random=types.SimpleNamespace(seed=lambda s: seeds_seen.append(s)),
)
def _sf_read(buf, dtype="float32"):
    tag = float(buf.read().decode("ascii"))
    return Arr([tag] * 6000), 24000
def _sf_write(buf, audio, sr, **kw):
    buf.write(f"len={len(audio)},first={round(audio[0], 3)}".encode("ascii"))
fake_sf = types.SimpleNamespace(read=_sf_read, write=_sf_write)

sys.modules["mlx"] = types.SimpleNamespace(core=fake_mx)
sys.modules["mlx.core"] = fake_mx
sys.modules["soundfile"] = fake_sf
sys.modules["numpy"] = fake_np
sys.modules["mlx_audio"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts"] = types.SimpleNamespace()
sys.modules["mlx_audio.tts.utils"] = types.SimpleNamespace(load_model=lambda p: None)
sys.modules["mlx_audio.tts.models"] = types.SimpleNamespace(qwen3_tts=types.SimpleNamespace())
sys.modules["transformers"] = types.SimpleNamespace(AutoTokenizer=object)

spec = importlib.util.spec_from_file_location("voice_worker_guard", ${JSON.stringify(workerPyPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Capture pipe writes cleanly while keeping real stdout handle for JSON report
orig_pipe = mod.pipe
pipe_buf = io.StringIO()
mod.pipe = pipe_buf

# 1. Pure _icl_prompt checks
p_cont = mod._icl_prompt("She waited by the gate.", "Mira stepped inside.", "continue")
p_bang = mod._icl_prompt("Stand back!", "Mira stepped inside.", "continue")
p_ell = mod._icl_prompt("Wait...", "Mira stepped inside.", "continue")
p_sp = mod._icl_prompt("Stand back!", "Mira stepped inside.", "space")
p_qt = mod._icl_prompt("She waited by the gate.", 'He said "run!" and vanished.', "quote")

# 2. Fake Base model with controllable per-call audio marker & speaker embedding
class FakeModule(dict):
    def __getattr__(self, key):
        try: return dict.__getitem__(self, key)
        except KeyError: raise AttributeError(key)
    def __setattr__(self, key, val): dict.__setitem__(self, key, val)
    def __delattr__(self, key):
        try: dict.__delitem__(self, key)
        except KeyError: raise AttributeError(key)

def vec_for_cos(c):
    return [c, math.sqrt(max(0.0, 1.0 - c * c))]

calls = []
plan = []
reset_count = [0]

class FakeDecoder:
    def reset_streaming_state(self): reset_count[0] += 1
    def streaming_step(self, x): return [[Arr([0.0] * 10)]]

class FakeTok(FakeModule):
    decode_upsample_rate = 10
    def encode(self, x): return types.SimpleNamespace(shape=(1, 3, 1))
    def decode(self, codes): return None, 0

class FakeModel(FakeModule):
    speaker_encoder = object()
    def _generate_icl(self, **kw): pass
    def extract_speaker_embedding(self, audio):
        # First sample encodes the target cosine against ref [1.0, 0.0]
        v = float(audio[0])
        return vec_for_cos(1.0 if v >= 0.999 else v)
    def generate(self, **kw):
        idx = len(calls)
        calls.append({
            "text": kw["text"],
            "ref_text": kw["ref_text"],
            "temperature": kw["temperature"],
            "stream": kw.get("stream", False),
            "seed": seeds_seen[-1] if seeds_seen else None,
        })
        frames = plan[idx]
        for marker, n_samples, cancel_after in frames:
            yield types.SimpleNamespace(audio=Arr([marker] * n_samples), sample_rate=24000)
            if cancel_after:
                mod._cancel_event.set()

mod.kind = "base"
mod.silent_codes = types.SimpleNamespace(shape=(1, 3, 1))
mod.model = FakeModel()
mod.model.speech_tokenizer = FakeTok()
mod.model.speech_tokenizer.decoder = FakeDecoder()
_pcm = struct.pack("<h", 32767) * 6000
_wav = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(_pcm), b"WAVE", b"fmt ", 16, 1, 1, 24000, 48000, 2, 16, b"data", len(_pcm)) + _pcm
ref_b64 = base64.b64encode(_wav).decode("ascii")

def run_case(frames_plan, **extra):
    calls.clear(); seeds_seen.clear(); plan.clear(); plan.extend(frames_plan)
    pipe_buf.seek(0); pipe_buf.truncate(0); reset_count[0] = 0
    mod._cancel_event.clear()
    job = {"audio": ref_b64, "transcript": "Hello there.", "text": "Mira waited outside.", "seed": 331,
           "performance": {"temperature": 0.70, "top_p": 0.96}, **extra}
    out = base64.b64decode(mod.render(job)).decode("ascii")
    return out, list(calls), pipe_buf.getvalue(), reset_count[0]

# Case A: Passing take (0.992) -> 1 attempt only, continuation boundary applied
out_pass, calls_pass, _, _ = run_case([[(0.992, 60000, False)]])

# Case B: Drifted Attempt 1 (0.965, 60000) -> retries with seed+1, quote framing, cooler temp <= 0.58, recovers on 0.993 (60400)
out_rec, calls_rec, _, _ = run_case([[(0.965, 60000, False)], [(0.993, 60400, False)]])

# Case C: All attempts below floor -> picks highest-similarity candidate (0.978/60400 over 0.960/60000 and 0.971/60800)
out_best, calls_best, _, _ = run_case([[(0.960, 60000, False)], [(0.978, 60400, False)], [(0.971, 60800, False)]])

# Case D: Very short clip (< 0.5s) skips retry; 1.1s short drift (0.950 < 0.956) DOES retry & recover!
out_short, calls_short, _, _ = run_case([[(0.930, 10000, False)]])
out_short_drift, calls_short_drift, _, _ = run_case([[(0.950, 26400, False)], [(0.975, 28800, False)]])

# Case D2: Dramatic scream at 0.940 does NOT false-positive retry; catastrophic dramatic collapse (0.900) retries preserving "space"
out_dram_ok, calls_dram_ok, _, _ = run_case(
    [[(0.940, 60000, False)]],
    transcript="Stand back!",
    performance={"delivery": "scream", "temperature": 0.82, "top_p": 0.965},
)
out_dram_rec, calls_dram_rec, _, _ = run_case(
    [[(0.900, 60000, False)], [(0.950, 60400, False)]],
    transcript="Stand back!",
    performance={"delivery": "scream", "temperature": 0.82, "top_p": 0.965},
)

# Case E: Streaming (progressive=True) chunk 1 drifts (0.962) -> 0 pcm emitted, decoder reset, non-streaming retry recovers!
out_stream_rec, calls_stream_rec, pipe_stream_rec, resets_stream_rec = run_case(
    [[(0.962, 38400, False), (0.962, 24000, False)], [(0.991, 60400, False)]],
    progressive=True,
)

# Case F: Streaming chunk 1 passes (0.985) -> emits pcm live, 1 attempt only!
out_stream_ok, calls_stream_ok, pipe_stream_ok, _ = run_case(
    [[(0.985, 38400, False), (0.985, 24000, False)]],
    progressive=True,
)

# Case G: Cancellation right after drifted Attempt 1 aborts immediately without retrying
calls.clear(); seeds_seen.clear(); plan.clear(); plan.extend([[(0.960, 60000, True)], [(0.995, 60400, False)]])
mod._cancel_event.clear()
cancelled_before_retry = False
try:
    mod.render({"audio": ref_b64, "transcript": "Hello there.", "text": "Mira waited outside.", "seed": 331,
                "performance": {"temperature": 0.70, "top_p": 0.96}})
except mod.CancelledError:
    cancelled_before_retry = True
cancel_attempts = len(calls)

print(json.dumps({
    "p_cont": list(p_cont), "p_bang": list(p_bang), "p_ell": list(p_ell), "p_sp": list(p_sp), "p_qt": list(p_qt),
    "pass_calls": len(calls_pass), "pass_first": calls_pass[0],
    "rec_calls": calls_rec, "rec_out": out_rec,
    "best_calls": len(calls_best), "best_out": out_best, "best_retry1_ref": calls_best[1]["ref_text"], "best_retry2_ref": calls_best[2]["ref_text"],
    "short_calls": len(calls_short), "short_drift_calls": len(calls_short_drift), "short_drift_out": out_short_drift,
    "dram_ok_calls": len(calls_dram_ok), "dram_rec_calls": calls_dram_rec,
    "stream_rec_calls": calls_stream_rec, "stream_rec_pipe": pipe_stream_rec, "stream_rec_resets": resets_stream_rec,
    "stream_ok_calls": len(calls_stream_ok), "stream_ok_has_pcm": "pcm " in pipe_stream_ok,
    "cancelled_before_retry": cancelled_before_retry, "cancel_attempts": cancel_attempts,
}), file=orig_pipe)
`], { encoding: 'utf8' }).trim());

    assert.deepEqual(pyCheck.p_cont, ['She waited by the gate,', ' Mira stepped inside.']);
    assert.deepEqual(pyCheck.p_bang, ['Stand back,', ' Mira stepped inside.']);
    assert.deepEqual(pyCheck.p_ell, ['Wait...', ' Mira stepped inside.']);
    assert.deepEqual(pyCheck.p_sp, ['Stand back!', ' Mira stepped inside.']);
    assert.deepEqual(pyCheck.p_qt, ['"She waited by the gate.', " He said 'run!' and vanished.\""]);

    assert.equal(pyCheck.pass_calls, 1, 'Passing take must never retry');
    assert.equal(pyCheck.pass_first.ref_text, '"Hello there.');
    assert.equal(pyCheck.pass_first.text, ' Mira waited outside."');

    assert.equal(pyCheck.rec_calls.length, 2, 'Drifted take must retry and stop once recovered');
    assert.equal(pyCheck.rec_calls[1].seed, 332);
    assert.ok(pyCheck.rec_calls[1].temperature <= 0.58);
    assert.match(pyCheck.rec_out, /^len=66400,/, 'Recovered retry candidate must be returned');

    assert.equal(pyCheck.best_calls, 3, 'Bounded to at most 2 retries (3 total attempts)');
    assert.equal(pyCheck.best_retry1_ref, 'Hello there,', 'Retry 1 alternates to continue framing');
    assert.equal(pyCheck.best_retry2_ref, '"Hello there.', 'Retry 2 falls back to cooler quote framing');
    assert.match(pyCheck.best_out, /^len=66400,/, 'Best-of-attempts fallback must keep highest-similarity candidate');
    assert.equal(pyCheck.short_calls, 1, 'Very short <0.5s clip must skip speaker-drift retry');
    assert.equal(pyCheck.short_drift_calls, 2, 'Short 1.1s drifted clip (0.950 < ~0.960) must retry and recover');
    assert.match(pyCheck.short_drift_out, /^len=34800,/, 'Short 1.1s retry must return recovered candidate');
    assert.equal(pyCheck.dram_ok_calls, 1, 'Genuine dramatic scream at 0.940 must NOT trigger false-positive retry');
    assert.equal(pyCheck.dram_rec_calls.length, 2, 'Catastrophic dramatic collapse (<0.925) must retry');
    assert.equal(pyCheck.dram_rec_calls[1].ref_text, 'Stand back!', 'Dramatic retry must preserve exclamation punctuation');
    assert.ok(pyCheck.dram_rec_calls[1].temperature >= 0.70, 'Dramatic retry must keep energetic temperature');

    assert.equal(pyCheck.stream_rec_calls.length, 2, 'Streaming chunk-1 drift must abort and recover non-streaming');
    assert.equal(pyCheck.stream_rec_calls[0].stream, true);
    assert.equal(pyCheck.stream_rec_calls[1].stream, false);
    assert.equal(pyCheck.stream_rec_pipe, '', 'Drifted streaming attempt must emit ZERO pcm packets before aborting');
    assert.ok(pyCheck.stream_rec_resets >= 1, 'Streaming decoder must reset on chunk-1 drift abort');

    assert.equal(pyCheck.stream_ok_calls, 1, 'Healthy streaming chunk 1 must proceed with zero retry');
    assert.equal(pyCheck.stream_ok_has_pcm, true, 'Healthy streaming chunk 1 must emit live pcm packets');

    assert.equal(pyCheck.cancelled_before_retry, true);
    assert.equal(pyCheck.cancel_attempts, 1, 'Cancellation must abort cleanly without starting a retry');
});

test('speaker attribution: possessive action-beat lead-in, anaphoric role-epithet promotion, trailing paragraph trim & Apple-to-LLM cast fallback', async (t) => {
    const { parsePassage, startAttribution } = await import('../server/relay/voice/script.mjs');

    const rows = [
        { book: 'B', key: 'k1', revision: 'r1', entry: { uid: 0, comment: 'Pipkin', depart_type: 'character', key: ['Pipkin'] } },
        { book: 'B', key: 'k2', revision: 'r2', entry: { uid: 1, comment: 'Rook', depart_type: 'character', key: ['Rook'] } },
        { book: 'B', key: 'k3', revision: 'r3', entry: { uid: 2, comment: 'Clara', depart_type: 'character', key: ['Clara'] } },
        { book: 'B', key: 'k4', revision: 'r4', entry: { uid: 3, comment: 'Bram', depart_type: 'character', key: ['Bram'] } },
    ];
    const spriteRules = {
        enabled: true,
        voiceArchetypes: {
            enabled: true,
            archetypes: [{ id: 'sprite', nounPattern: 'sprite', thirdPersonSpeech: true }],
        },
    };

    // 1. Possessive action-beat lead-in ("Pipkin's ears press flat... He glances down at Rook, then back to you... \"Bram cannot walk...\"")
    //    resolves lexically to Pipkin without needing any external caster!
    const p1 = "Pipkin's ears press flat against his head at the sharpness in your tone. He glances down at Rook, then back to you, his fingers knotting together. \"Bram cannot walk, Captain. Clara cannot leave the lantern unlit.\"";
    const a1 = startAttribution(parsePassage(p1, spriteRules), {
        rows, defaults: ['Pipkin', 'Clara'], player: true, scene: { active: ['Pipkin', 'Rook'], prior: new Map() }, worldRules: spriteRules,
    });
    assert.equal(a1.unresolved(), false, 'Unambiguous possessive action-beat paragraph must resolve lexically');
    assert.equal(a1.spans.filter(s => s.dialogue)[0].speaker, 'Pipkin');

    // 2. Two-quote paragraph with action-beat lead-in + ", his voice softening" bridge resolves BOTH quotes to Pipkin lexically
    const p2 = 'Pipkin straightens his spine, his large ears flattening against his head. He looks at you with genuine distress. "The wood is wet, Captain." He glances toward the doorway where Rook stands, his voice softening slightly. "Rook came to warn us about the frost."';
    const a2 = startAttribution(parsePassage(p2, spriteRules), {
        rows, defaults: ['Pipkin'], player: true, scene: { active: ['Pipkin', 'Rook'], prior: new Map() }, worldRules: spriteRules,
    });
    assert.equal(a2.unresolved(), false);
    assert.deepEqual(a2.spans.filter(s => s.dialogue).map(s => s.speaker), ['Pipkin', 'Pipkin']);

    // 3. Negative safety guards on action-beat lead-in: coordinate pair, viewpoint turn, and relative-clause switch must stay unresolved
    for (const neg of [
        'Pipkin and Rook stand by the hearth. "Who left the door open?"',
        'Pipkin looks up at you. You cross your arms. "Why did the fire go out?"',
        'Pipkin glances toward Rook, who smiles nervously. "We tried our best."',
        'Pipkin looks at Clara, and Clara shakes her head. "Not tonight."',
    ]) {
        const an = startAttribution(parsePassage(neg, spriteRules), {
            rows, defaults: ['Pipkin', 'Clara'], player: true, scene: { active: ['Pipkin', 'Rook', 'Clara'], prior: new Map() }, worldRules: spriteRules,
        });
        assert.equal(an.spans.filter(s => s.dialogue)[0].speaker, '', `Ambiguous lead-in must stay unresolved: ${neg}`);
    }

    // 4. Anaphoric role-epithet promotion: named subject right before "the male sprite rasps" / "the boy whispers"
    //    promotes BOTH linked quotes to the named character, while gender mismatch stays unpromoted!
    const p4 = [
        'Pipkin tries to spark the wet logs, but the wood only hisses. Bram opens one eye, his gaze dim. "Bram tried," the male sprite rasps. "Bram tried all night."',
        'Rook stands on the threshold, looking up with pleading eyes. "Captain," the boy whispers. "Please help us."',
        'Clara steps forward, her eyes wide. "Wait a moment," the boy murmurs.',
    ].join('\n\n');
    const a4 = startAttribution(parsePassage(p4, spriteRules), {
        rows, defaults: ['Pipkin'], player: true, scene: { active: ['Pipkin', 'Bram', 'Rook', 'Clara'], prior: new Map() }, worldRules: spriteRules,
    });
    assert.deepEqual(
        a4.spans.filter(s => s.dialogue).map(s => s.speaker),
        ['Bram', 'Bram', 'Rook', 'Rook', 'boy'],
        'Anaphoric role epithets must promote to matching same-paragraph named characters and reject gender mismatches',
    );

    // 5. Trailing narration-only paragraphs after the last dialogue paragraph are trimmed from caster requests,
    //    and castingCue recognizes possessive subjects ("Clara's hand trembles...")
    let seenCastReq = null;
    const p5 = [
        'Clara and Bram stand in the hallway.',
        'Clara’s hand trembles. You step beside her. "We have to check the cellar."',
        'Silence hangs over the yard, heavy with the memory of blood and screams from the battle.',
    ].join('\n\n');
    const a5 = startAttribution(parsePassage(p5), {
        rows, defaults: ['Clara'], player: true, scene: { active: ['Clara', 'Bram'], prior: new Map() },
    });
    await a5.finish(async (req) => { seenCastReq = req; return { 1: 'Clara' }; }, '');
    assert.equal(seenCastReq.paragraphs.length, 2, 'Trailing non-dialogue paragraph must be trimmed before sending to caster');
    assert.equal(seenCastReq.paragraphs.join(' ').includes('blood and screams'), false);
    assert.equal(seenCastReq.questions[0].actor, 'Clara', 'castingCue must recognize possessive subject');

    // 6. Apple FoundationModels (`voice-cast` / `voice-tone`) is OFF by default even on macOS when binaries exist,
    //    and only runs when explicitly opted in via `tts.appleModels: true` (still falling back to local LLM on refusal).
    if (process.platform === 'darwin') {
        const { castBackend } = await import('../server/relay/voice/apple.mjs');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-cast-fb-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const fakeTtsRoot = path.join(tmp, 'tts');
        fs.mkdirSync(fakeTtsRoot, { recursive: true });
        const castHitFile = path.join(tmp, 'cast-ran');
        const toneHitFile = path.join(tmp, 'tone-ran');
        // Fake voice-cast binary records invocation and exits 0 with empty stdout (simulating guardrail refusal)
        fs.writeFileSync(path.join(fakeTtsRoot, 'voice-cast'), `#!/bin/sh\necho 1 > "${castHitFile}"\nexit 0\n`, { mode: 0o755 });
        // Fake voice-tone binary records invocation
        fs.writeFileSync(path.join(fakeTtsRoot, 'voice-tone'), `#!/bin/sh\necho 1 > "${toneHitFile}"\nexit 0\n`, { mode: 0o755 });

        assert.equal(castBackend(fakeTtsRoot), 'lexical', 'castBackend must stay off (lexical) unless appleModels: true');
        assert.equal(castBackend(fakeTtsRoot, { appleModels: true }), 'apple', 'castBackend reports apple only when opted in');

        const chatsDir = path.join(tmp, 'chats', 'Narrator');
        const worldsDir = path.join(tmp, 'worlds');
        fs.mkdirSync(chatsDir, { recursive: true });
        fs.mkdirSync(worldsDir, { recursive: true });
        fs.writeFileSync(path.join(worldsDir, 'BookFb.json'), JSON.stringify({
            entries: {
                0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Navigator.' },
                1: { uid: 1, comment: 'Marcus', depart_type: 'character', key: ['Marcus'], content: 'Watchman.' },
            },
        }));
        const savedMes = 'Elena and Marcus stand on the pier.\n\n"Did you hear that?"\n\n"Only the tide."';
        fs.writeFileSync(path.join(chatsDir, 'CastFb.jsonl'), [
            { chat_metadata: { integrity: 'int-fb-1', book: 'BookFb', depart: { title: 'CastFb' } } },
            { is_user: false, is_system: false, mes: 'Elena looked out over the dark water.' },
            { is_user: false, is_system: false, mes: savedMes },
        ].map(x => JSON.stringify(x)).join('\n') + '\n');

        let llmCalls = 0;
        const fakeEngine = {
            backend: 'koboldcpp',
            busy: false,
            modelName: async () => 'Qwen3-32B',
            modelProps: async () => ({ chat_template: '<|im_start|>{{content}}<|im_end|>' }),
            async complete() {
                llmCalls++;
                return new Response(JSON.stringify({ choices: [{ text: '{"1":"Elena","2":"Marcus"}' }] }), { status: 200 });
            },
        };
        const fakePreset = {
            id: 'elena-preset',
            defaultFor: 'Elena',
            transcript: 'Hello.',
            read: () => makePcmWav({ frames: 2400 }),
            styles: { cry: { transcript: 'Please.', read: () => makePcmWav({ frames: 2400 }), performance: { seed: 1, temperature: 0.7, top_p: 0.9 } } },
        };
        const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };

        // 6a. Default (appleModels omitted / false): NEVER spawns voice-cast or voice-tone; uses local Story AI directly
        const relayDefault = createVoiceRelay({
            memory: createMemoryStore(),
            userKey: () => 'u-default',
            engine: fakeEngine,
            tts: { root: fakeTtsRoot },
            worker: { available: () => true, idleForPreview: () => true, render: async () => makePcmWav({ frames: 2400 }), pause() {}, close() {} },
            catalog: () => [fakePreset],
        });
        t.after(() => relayDefault.close());
        const stDefault = await relayDefault.dispatch({
            user: { directories: dirs },
            body: { avatar: 'Narrator.png', file: 'CastFb', tryId: '', integrity: 'int-fb-1', action: 'settings' },
        });
        assert.equal(stDefault.capabilities.cast, 'llm', 'Default cast capability must be llm even when Apple binaries exist');
        assert.equal(stDefault.capabilities.appleModels, false, 'appleModels must be false by default');

        const plannedDefault = await relayDefault.dispatch({
            user: { directories: dirs },
            body: { avatar: 'Narrator.png', file: 'CastFb', tryId: '', integrity: 'int-fb-1', action: 'plan', mode: 'dialogue', index: 1, expected: savedMes },
        });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(fs.existsSync(castHitFile), false, 'Default config must NEVER execute Apple voice-cast');
        assert.equal(fs.existsSync(toneHitFile), false, 'Default config must NEVER execute Apple voice-tone');
        assert.equal(llmCalls, 1, 'Default config must use local LLM caster directly');
        assert.deepEqual(plannedDefault.parts.map(p => p.label), ['Elena', 'Marcus']);

        // 6b. Opt-in (appleModels: true): runs voice-cast first and still falls back to local LLM caster on guardrail refusal
        const relayOptIn = createVoiceRelay({
            memory: createMemoryStore(),
            userKey: () => 'u-optin',
            engine: fakeEngine,
            tts: { root: fakeTtsRoot, appleModels: true },
            worker: { available: () => true, idleForPreview: () => true, render: async () => makePcmWav({ frames: 2400 }), pause() {}, close() {} },
            catalog: () => [],
        });
        t.after(() => relayOptIn.close());
        const stOptIn = await relayOptIn.dispatch({
            user: { directories: dirs },
            body: { avatar: 'Narrator.png', file: 'CastFb', tryId: '', integrity: 'int-fb-1', action: 'settings' },
        });
        assert.equal(stOptIn.capabilities.cast, 'apple', 'Opted-in appleModels reports apple cast capability');
        assert.equal(stOptIn.capabilities.appleModels, true);

        const plannedOptIn = await relayOptIn.dispatch({
            user: { directories: dirs },
            body: { avatar: 'Narrator.png', file: 'CastFb', tryId: '', integrity: 'int-fb-1', action: 'plan', mode: 'dialogue', index: 1, expected: savedMes },
        });
        assert.equal(fs.existsSync(castHitFile), true, 'Opted-in appleModels must attempt Apple voice-cast');
        assert.equal(llmCalls, 2, 'When opted-in Apple voice-cast returns empty/null, relay must fall back to local LLM caster');
        assert.deepEqual(plannedOptIn.parts.map(p => p.label), ['Elena', 'Marcus']);
    }

    // 7. Un-carded character discovery (person verb / pronoun follow-up / self-introduction) & unpromoted role epithets
    {
        const spriteRules = {
            voiceArchetypes: {
                enabled: true,
                archetypes: [{ id: 'sprite', label: 'Sprite', nounPattern: 'sprites?', subtypes: [] }],
            },
        };
        // 7a. Un-carded character subject ("Alden watches...") and self-intro ("I am Dorian Vale,") enter candidates
        let seenUncarded = null;
        const pUncarded = [
            'Alden watches Elena across the table. He picks up a goblet.',
            '"Your staff is bold," he says.',
        ].join('\n\n');
        const aUncarded = startAttribution(parsePassage(pUncarded), {
            rows, defaults: ['Elena'], player: true, scene: { active: ['Elena'], prior: new Map() },
        });
        await aUncarded.finish(async (req) => { seenUncarded = req; return { 1: 'Alden' }; }, '');
        assert.ok(seenUncarded?.candidates.includes('Alden'), 'Un-carded narration subject with animate verb / pronoun must enter candidates');
        assert.equal(aUncarded.spans.filter(s => s.dialogue)[0].speaker, 'Alden');

        let seenIntro = null;
        const pIntro = [
            'The stranger stops at the doorway.',
            '"I am Dorian Vale," he announces.',
        ].join('\n\n');
        const aIntro = startAttribution(parsePassage(pIntro), {
            rows, defaults: ['Elena'], player: true, scene: { active: ['Elena'], prior: new Map() },
        });
        await aIntro.finish(async (req) => { seenIntro = req; return { 1: 'Dorian Vale' }; }, '');
        assert.ok(seenIntro?.candidates.includes('Dorian Vale'), 'Self-introduction full name inside dialogue must enter candidates');
        assert.equal(aIntro.spans.filter(s => s.dialogue)[0].speaker, 'Dorian Vale');

        // 7b. Paragraph-opening generic role epithet ("the male sprite") delegates to caster with `epithet` hint
        //     and promotes both primary & linked continuation quotes, without tripping ellipsis stutter vocative rejection
        let seenEpithet = null;
        const pEpithet = [
            'Bram steps forward, head bowed.',
            'Clara follows behind him.',
            '"Bram… Bram is sorry," the male sprite rasps. "Bram only meant to help."',
        ].join('\n\n');
        const aEpithet = startAttribution(parsePassage(pEpithet, spriteRules), {
            rows, defaults: ['Clara'], player: true, scene: { active: ['Bram', 'Clara'], prior: new Map() }, worldRules: spriteRules,
        });
        assert.equal(aEpithet.unresolved(), true, 'Unpromoted generic role epithet must request casting when named candidates exist');
        await aEpithet.finish(async (req) => { seenEpithet = req; return { 1: 'Bram', 2: 'Bram' }; }, '');
        assert.equal(seenEpithet?.questions[0]?.epithet, 'male sprite');
        assert.deepEqual(aEpithet.spans.filter(s => s.dialogue).map(s => s.speaker), ['Bram', 'Bram']);

        // 7c. Genuine unnamed NPC role epithet restores cleanly to the role label when caster returns null
        const pGuard = [
            'Elena and Marcus reach the gate.',
            '"Halt!" the guard barks. "Papers, now."',
        ].join('\n\n');
        const aGuard = startAttribution(parsePassage(pGuard), {
            rows, defaults: ['Elena'], player: true, scene: { active: ['Elena', 'Marcus'], prior: new Map() },
        });
        await aGuard.finish(async () => ({ 1: null, 2: null }), '');
        assert.deepEqual(aGuard.spans.filter(s => s.dialogue).map(s => s.speaker), ['guard', 'guard'], 'Null cast must restore generic role epithet for genuinely unnamed NPCs');
    }

    // 8. Real createEngine + front-door + onGeneration -> voices.beforeGeneration wiring must NEVER self-abort castWithLlm
    {
        const http = await import('node:http');
        const { createEngine } = await import('../server/relay/engine.mjs');
        let upstreamCompletions = 0;
        const srv = http.createServer((req, res) => {
            let raw = '';
            req.on('data', c => { raw += c; });
            req.on('end', () => {
                if (req.url === '/v1/models') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
                    return;
                }
                if (req.url === '/props') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ chat_template: '<|im_start|>{{content}}<|im_end|>' }));
                    return;
                }
                if (req.url === '/v1/completions') {
                    upstreamCompletions++;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ choices: [{ text: '{"1":"Elena","2":"Marcus"}' }] }));
                    return;
                }
                res.writeHead(404);
                res.end();
            });
        });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        t.after(() => srv.close());
        const port = srv.address().port;

        let onGenCount = 0;
        let relayRef = null;
        const eng = createEngine({
            backend: 'openai-compat',
            kcppHost: '127.0.0.1',
            kcppPort: port,
            protectTries: false,
            onGeneration: () => {
                onGenCount++;
                relayRef?.beforeGeneration();
            },
            log: () => {},
        });
        await eng.listen();
        t.after(() => eng.close());

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-live-wire-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const chatsDir = path.join(tmp, 'chats', 'Narrator');
        const worldsDir = path.join(tmp, 'worlds');
        fs.mkdirSync(chatsDir, { recursive: true });
        fs.mkdirSync(worldsDir, { recursive: true });
        fs.writeFileSync(path.join(worldsDir, 'BookWire.json'), JSON.stringify({
            entries: {
                0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Navigator.' },
                1: { uid: 1, comment: 'Marcus', depart_type: 'character', key: ['Marcus'], content: 'Watchman.' },
            },
        }));
        const mes = 'Elena and Marcus stand on the pier.\n\n"Did you hear that?"\n\n"Only the tide."';
        fs.writeFileSync(path.join(chatsDir, 'WireStory.jsonl'), [
            { chat_metadata: { integrity: 'int-wire-1', book: 'BookWire', depart: { title: 'WireStory' } } },
            { is_user: false, is_system: false, mes },
        ].map(x => JSON.stringify(x)).join('\n') + '\n');

        const llmBusy = () => !!(eng.busy || eng.door.active || eng.door.holding || !eng.door.listening);
        relayRef = createVoiceRelay({
            memory: createMemoryStore(),
            userKey: () => 'u-wire',
            engine: eng,
            tts: { root: path.join(tmp, 'no-tts') },
            busy: llmBusy,
            llmBusy,
            worker: { available: () => true, idleForPreview: () => true, render: async () => makePcmWav({ frames: 2400 }), pause() {}, close() {} },
            catalog: () => [],
        });
        t.after(() => relayRef.close());

        const planned = await relayRef.dispatch({
            user: { directories: { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir } },
            body: { avatar: 'Narrator.png', file: 'WireStory', tryId: '', integrity: 'int-wire-1', action: 'plan', mode: 'dialogue', index: 0, expected: mes },
        });
        assert.equal(upstreamCompletions, 1, 'castWithLlm through real front-door must succeed in 1 call without self-aborting');
        assert.equal(onGenCount, 0, 'Voice helper completions must NOT fire onGeneration -> voices.beforeGeneration');
        assert.deepEqual(planned.parts.map(p => p.label), ['Elena', 'Marcus']);

        // Non-voice story completion MUST still trigger onGeneration so voice yields GPU priority
        const storyRes = await eng.complete({
            body: { prompt: 'You step through the gate.', max_tokens: 8, stream: false },
            ctx: { user: 'u-wire', role: 'admin', avatar: 'Narrator.png', chat: 'WireStory' },
            telemetry: { kind: 'story' },
        });
        assert.equal(storyRes.status, 200);
        assert.equal(onGenCount, 1, 'Non-voice story completions must still fire onGeneration');
    }
});

// V8: removed dead action 'listen-player' is rejected
test('V8: removed dead action listen-player is rejected by dispatch and handle', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-listen-player-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(path.join(worldsDir, 'Chat Book LP.json'), JSON.stringify({ entries: {} }));
    fs.writeFileSync(path.join(chatsDir, 'ListenPlayer.jsonl'), [
        { chat_metadata: { integrity: 'int-lp-1', book: 'Chat Book LP', depart: { title: 'Listen Player' } } },
        { is_user: false, mes: 'The quay is quiet.' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const req = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'ListenPlayer', tryId: '', integrity: 'int-lp-1', ...body },
    });
    const relay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-lp',
        worker: {
            available: () => true,
            idleForPreview: () => true,
            render: async () => Buffer.alloc(0),
            pause() {},
            close() {},
        },
        catalog: () => [],
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => relay.close());

    await assert.rejects(() => relay.dispatch(req({ action: 'listen-player' })), /Unavailable/);
    await assert.rejects(
        () => relay.dispatch(req({ action: 'listen-player', target: { kind: 'player', scope: 'story' } })),
        /Unknown action/,
    );

    let statusCode = 200;
    let payload = null;
    const res = {
        headersSent: false,
        writableFinished: false,
        once() {},
        set() {},
        status(code) { statusCode = code; return this; },
        json(obj) { payload = obj; this.writableFinished = true; },
    };
    await relay.handle(req({ action: 'listen-player' }), res);
    assert.equal(statusCode, 409);
    assert.deepEqual(payload, { error: 'voice_unavailable' });
});

test('Voice Studio action listen across narrator, player, card, temp, standalone default, and resolveOpaqueSourceWav blend sources', async (t) => {
    const { savePlayerDefault, deletePlayerDefault } = await import('../server/relay/voice/library.mjs');
    const { silentRefWav } = await import('../server/relay/voice/presets.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-studio-listen-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });

    const elenaBook = {
        entries: {
            0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Harbour navigator.' },
            1: { uid: 1, comment: 'Bram', depart_type: 'character', key: ['Bram'], content: 'Lantern keeper.' },
        },
    };
    fs.writeFileSync(path.join(worldsDir, 'StudioBook.json'), JSON.stringify(elenaBook));

    const presetRules = normalizeWorldRules({
        enabled: true,
        name: 'Preset World',
        narrator: { enabled: true, preset: 'NarrPreset' },
        voicePresets: { allowDefaultPresets: true },
    });
    const customNarrRules = normalizeWorldRules({
        enabled: true,
        name: 'Custom Narrator World',
        narrator: { enabled: true, pitch: 'low', seed: 4242 },
    });

    const storyAMes = 'Lantern light flickers. "Stand back," Mara called.';
    fs.writeFileSync(path.join(chatsDir, 'StudioA.jsonl'), [
        { chat_metadata: { integrity: 'int-st-a', book: 'StudioBook', depart: { title: 'StudioA', worldRules: presetRules } } },
        { is_user: false, mes: storyAMes },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const storyBMes = 'Rain drums on the dock.';
    fs.writeFileSync(path.join(chatsDir, 'StudioB.jsonl'), [
        { chat_metadata: { integrity: 'int-st-b', book: 'StudioBook', depart: { title: 'StudioB', worldRules: customNarrRules } } },
        { is_user: false, mes: storyBMes },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const reqA = (body) => ({ user: { directories: dirs }, body: { avatar: 'Narrator.png', file: 'StudioA', tryId: '', integrity: 'int-st-a', ...body } });
    const reqB = (body) => ({ user: { directories: dirs }, body: { avatar: 'Narrator.png', file: 'StudioB', tryId: '', integrity: 'int-st-b', ...body } });
    const reqStandalone = (body) => ({ user: { directories: dirs }, body });

    const elenaAuditionWav = makePcmWav({ frames: 12000, fillByte: 0x12 });
    const narrPresetWav = makePcmWav({ frames: 12000, fillByte: 0x13 });
    const legacyPlayerWav = makePcmWav({ frames: 12000, fillByte: 0x14 });
    const defPlayerWav = makePcmWav({ frames: 12000, fillByte: 0x15 });
    const mlxWav = makePcmWav({ frames: 12000, fillByte: 0x24 });
    const whisperWav = makePcmWav({ frames: 12000, fillByte: 0x25 });
    const directWav = makePcmWav({ frames: 12000, fillByte: 0x36 });
    const silentWav = silentRefWav();

    const catalogPresets = [
        {
            id: 'ElenaPreset',
            defaultFor: 'Elena',
            forPlayer: false,
            seed: 101,
            transcript: 'Elena base.',
            read: () => Buffer.from(mlxWav),
            readAudition: () => Buffer.from(elenaAuditionWav),
        },
        {
            id: 'NarrPreset',
            defaultFor: '',
            forPlayer: false,
            seed: 202,
            transcript: 'Narrator preset.',
            read: () => Buffer.from(narrPresetWav),
        },
        {
            id: 'LegacyPlayer',
            defaultFor: '',
            forPlayer: true,
            seed: 303,
            transcript: 'Legacy player.',
            read: () => Buffer.from(legacyPlayerWav),
        },
    ];

    let nextMlxWav = mlxWav;
    const mlxJobs = [];
    let includeLegacyPlayer = true;
    const mlxRelay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-studio',
        tts: { storybookDir: path.join(tmp, 'no-storybook') },
        worker: {
            available: () => true,
            idleForPreview: () => true,
            render: async (job) => {
                mlxJobs.push({
                    text: job.text,
                    hasAnchor: Buffer.isBuffer(job.design_anchor),
                    anchorByte: Buffer.isBuffer(job.design_anchor) ? job.design_anchor[44] : null,
                });
                return Buffer.from(nextMlxWav);
            },
            pause() {},
            close() {},
        },
        catalog: () => (includeLegacyPlayer ? catalogPresets : catalogPresets.filter(p => !p.forPlayer)),
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => mlxRelay.close());

    const directJobs = [];
    const directRelay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-studio',
        tts: { storybookDir: path.join(tmp, 'no-storybook') },
        worker: {
            directTts: true,
            available: () => true,
            idleForPreview: () => true,
            render: async (job) => { directJobs.push(job); return Buffer.from(directWav); },
            pause() {},
            close() {},
        },
        catalog: () => catalogPresets,
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => directRelay.close());

    // 1. Standalone default player info + listen (ticket, WAV default, directTts audio:null, MLX audio:null error)
    const standInfo = await mlxRelay.dispatch(reqStandalone({ action: 'info', target: { kind: 'player', scope: 'default' } }));
    assert.equal(standInfo.attached, false);
    const standPrev = await mlxRelay.dispatch(reqStandalone({
        action: 'preview',
        target: { kind: 'player', scope: 'default' },
        directions: 'Warm baritone',
    }));
    const standListenTicket = await mlxRelay.dispatch(reqStandalone({
        action: 'listen',
        target: { kind: 'player', scope: 'default' },
        ticket: standPrev.ticket,
    }));
    assert.equal(Buffer.from(standListenTicket.wav, 'base64').equals(mlxWav), true);

    const defRecipe = newRecipe(voiceFields({ accent: 'neutral' }));
    savePlayerDefault(dirs.root, { recipe: defRecipe, transcript: 'My default.', audio: Buffer.from(defPlayerWav) });
    const standListenDef = await mlxRelay.dispatch(reqStandalone({ action: 'listen', target: { kind: 'player', scope: 'default' } }));
    assert.equal(Buffer.from(standListenDef.wav, 'base64').equals(defPlayerWav), true);

    const oaiDefRecipe = newRecipe({ ...voiceFields({ accent: 'neutral' }), source: 'openai', ttsVoice: 'echo', speed: 1.0 });
    savePlayerDefault(dirs.root, { recipe: oaiDefRecipe, transcript: 'Direct default.', audio: null });
    const standListenDirect = await directRelay.dispatch(reqStandalone({ action: 'listen', target: { kind: 'player', scope: 'default' } }));
    assert.equal(Buffer.from(standListenDirect.wav, 'base64').equals(directWav), true);
    await assert.rejects(
        () => mlxRelay.dispatch(reqStandalone({ action: 'listen', target: { kind: 'player', scope: 'default' } })),
        { code: 'voice_missing' },
    );
    deletePlayerDefault(dirs.root);

    // 2. Card mode: default preset audition, attached card WAV, delivery take slot, and silent-placeholder re-render (MLX & directTts)
    const elenaInfo = await mlxRelay.dispatch(reqA({ action: 'info', card: { book: 'StudioBook', uid: 0, name: 'Elena' } }));
    const elenaCard = elenaInfo.target;
    const cardPresetListen = await mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'card', scope: 'story', card: elenaCard }, card: elenaCard }));
    assert.equal(Buffer.from(cardPresetListen.wav, 'base64').equals(elenaAuditionWav), true, 'unattached card with default preset must return readAudition');

    nextMlxWav = silentWav;
    const bramInfo = await mlxRelay.dispatch(reqA({ action: 'info', card: { book: 'StudioBook', uid: 1, name: 'Bram' } }));
    const bramCard = bramInfo.target;
    const bramSilentPrev = await mlxRelay.dispatch(reqA({ action: 'preview', target: { kind: 'card', scope: 'story', card: bramCard }, card: bramCard, directions: 'Gruff baritone' }));
    await mlxRelay.dispatch(reqA({ action: 'attach', target: { kind: 'card', scope: 'story', card: bramCard }, card: bramCard, ticket: bramSilentPrev.ticket }));
    nextMlxWav = mlxWav;
    const bramReRender = await mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'card', scope: 'story', card: bramCard }, card: bramCard }));
    assert.equal(Buffer.from(bramReRender.wav, 'base64').equals(mlxWav), true, 'silent placeholder on MLX card must re-render via ctx.render');

    const bramDirectListen = await directRelay.dispatch(reqA({ action: 'listen', target: { kind: 'card', scope: 'story', card: bramCard }, card: bramCard }));
    assert.equal(Buffer.from(bramDirectListen.wav, 'base64').equals(directWav), true, 'silent placeholder on directTts card must re-render via renderDirectTts');

    nextMlxWav = whisperWav;
    const bramWhisperPrev = await mlxRelay.dispatch(reqA({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card: bramCard, slot: 'whisper' },
        card: bramCard,
        directions: 'Soft whisper',
    }));
    await mlxRelay.dispatch(reqA({
        action: 'attach',
        target: { kind: 'card', scope: 'story', card: bramCard, slot: 'whisper' },
        card: bramCard,
        ticket: bramWhisperPrev.ticket,
    }));
    nextMlxWav = mlxWav;
    const bramSlotListen = await mlxRelay.dispatch(reqA({
        action: 'listen',
        target: { kind: 'card', scope: 'story', card: bramCard, slot: 'whisper' },
        card: bramCard,
    }));
    assert.equal(Buffer.from(bramSlotListen.wav, 'base64').equals(whisperWav), true);
    assert.equal(bramSlotListen.slot, 'whisper');

    // Fresh relay reloads persisted card voice + whisper delivery take from .attached on disk
    const reloadRelay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-studio',
        tts: { storybookDir: path.join(tmp, 'no-storybook') },
        worker: {
            available: () => true,
            idleForPreview: () => true,
            render: async () => Buffer.from(mlxWav),
            pause() {},
            close() {},
        },
        catalog: () => catalogPresets,
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => reloadRelay.close());
    const reloadedSlotListen = await reloadRelay.dispatch(reqA({
        action: 'listen',
        target: { kind: 'card', scope: 'story', card: bramCard, slot: 'whisper' },
        card: bramCard,
    }));
    assert.equal(Buffer.from(reloadedSlotListen.wav, 'base64').equals(whisperWav), true, 'reloaded relay must serve persisted delivery take');

    // action: 'cancel' through voice relay for ticket, tickets[], and batchId (story player + standalone default)
    const pCancel1 = await mlxRelay.dispatch(reqA({ action: 'preview', target: { kind: 'player', scope: 'story' }, directions: 'One', batchId: 'bcan1', keepSiblings: true }));
    const pCancel2 = await mlxRelay.dispatch(reqA({ action: 'preview', target: { kind: 'player', scope: 'story' }, directions: 'Two', batchId: 'bcan2', keepSiblings: true }));
    const pCancel3 = await mlxRelay.dispatch(reqA({ action: 'preview', target: { kind: 'player', scope: 'story' }, directions: 'Three', batchId: 'bcan3', keepSiblings: true }));
    await mlxRelay.dispatch(reqA({ action: 'cancel', target: { kind: 'player', scope: 'story' }, ticket: pCancel1.ticket }));
    await mlxRelay.dispatch(reqA({ action: 'cancel', target: { kind: 'player', scope: 'story' }, tickets: [pCancel2.ticket] }));
    await mlxRelay.dispatch(reqA({ action: 'cancel', target: { kind: 'player', scope: 'story' }, batchId: 'bcan3' }));
    for (const gone of [pCancel1.ticket, pCancel2.ticket, pCancel3.ticket]) {
        await assert.rejects(() => mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'player', scope: 'story' }, ticket: gone })), /Voice expired/);
    }
    const sCancel1 = await mlxRelay.dispatch(reqStandalone({ action: 'preview', target: { kind: 'player', scope: 'default' }, directions: 'S1', batchId: 'sbcan1' }));
    const sCancel2 = await mlxRelay.dispatch(reqStandalone({ action: 'preview', target: { kind: 'player', scope: 'default' }, directions: 'S2', batchId: 'sbcan2' }));
    const sCancel3 = await mlxRelay.dispatch(reqStandalone({ action: 'preview', target: { kind: 'player', scope: 'default' }, directions: 'S3', batchId: 'sbcan3' }));
    await mlxRelay.dispatch(reqStandalone({ action: 'cancel', target: { kind: 'player', scope: 'default' }, ticket: sCancel1.ticket }));
    await mlxRelay.dispatch(reqStandalone({ action: 'cancel', target: { kind: 'player', scope: 'default' }, tickets: [sCancel2.ticket] }));
    await mlxRelay.dispatch(reqStandalone({ action: 'cancel', target: { kind: 'player', scope: 'default' }, batchId: 'sbcan3' }));
    for (const gone of [sCancel1.ticket, sCancel2.ticket, sCancel3.ticket]) {
        await assert.rejects(() => mlxRelay.dispatch(reqStandalone({ action: 'listen', target: { kind: 'player', scope: 'default' }, ticket: gone })));
    }

    // 3. Narrator mode: unattached MLX, unattached directTts, and attached custom narrator
    const narrMlxListen = await mlxRelay.dispatch(reqB({ action: 'listen', target: { kind: 'narrator', scope: 'story' } }));
    assert.equal(Buffer.from(narrMlxListen.wav, 'base64').equals(mlxWav), true);
    const narrDirectListen = await directRelay.dispatch(reqB({ action: 'listen', target: { kind: 'narrator', scope: 'story' } }));
    assert.equal(Buffer.from(narrDirectListen.wav, 'base64').equals(directWav), true);

    // 4. Player mode (story scope): saved user default WAV, directTts user default audio:null, legacy preset, and missing error
    savePlayerDefault(dirs.root, { recipe: defRecipe, transcript: 'Default player.', audio: Buffer.from(defPlayerWav) });
    const playerDefListen = await mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'player', scope: 'story' } }));
    assert.equal(Buffer.from(playerDefListen.wav, 'base64').equals(defPlayerWav), true);

    savePlayerDefault(dirs.root, { recipe: oaiDefRecipe, transcript: 'Direct player.', audio: null });
    const playerDirectListen = await directRelay.dispatch(reqA({ action: 'listen', target: { kind: 'player', scope: 'story' } }));
    assert.equal(Buffer.from(playerDirectListen.wav, 'base64').equals(directWav), true);
    deletePlayerDefault(dirs.root);

    const playerLegacyListen = await mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'player', scope: 'story' } }));
    assert.equal(Buffer.from(playerLegacyListen.wav, 'base64').equals(legacyPlayerWav), true);

    includeLegacyPlayer = false;
    await assert.rejects(
        () => mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'player', scope: 'story' } })),
        /No Player Voice configured/,
    );
    includeLegacyPlayer = true;

    // 5. Temp mode: speak un-carded Mara, then action: 'listen' with target.kind === 'temp'
    const plannedA = await mlxRelay.dispatch(reqA({ action: 'plan', mode: 'full', index: 0, expected: storyAMes }));
    const maraIdx = plannedA.parts.findIndex(p => p.label === 'Mara');
    assert.ok(maraIdx >= 0, 'Mara must appear in planned parts');
    const maraId = plannedA.parts[maraIdx].speakerId;
    await mlxRelay.dispatch(reqA({ action: 'speak', token: plannedA.token, part: maraIdx }));
    const tempListen = await mlxRelay.dispatch(reqA({ action: 'listen', target: { kind: 'temp', id: maraId } }));
    assert.equal(Buffer.from(tempListen.wav, 'base64').equals(mlxWav), true, 'temp target listen must return Mara resident WAV');

    // 6. resolveOpaqueSourceWav coverage (studio.mjs:199-207, 216-220, 231-235):
    //    (a) narrator with World Pack preset ('NarrPreset'), (b) narrator from narratorCache,
    //    (c) legacy player preset, (d) temp speaker, (e) explicit preset id
    const jobsBeforeBlend = mlxJobs.length;
    await mlxRelay.dispatch(reqA({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card: elenaCard },
        card: elenaCard,
        directions: 'Warm voice',
        blendFrom: { kind: 'narrator' },
    }));
    assert.equal(mlxJobs[jobsBeforeBlend].hasAnchor, true);
    assert.equal(mlxJobs[jobsBeforeBlend].anchorByte, 0x13, 'narrator preset blend must resolve NarrPreset WAV');

    // Populate ctx.narratorCache on StudioB via plan + speak on narrator part, then blend from narrator
    const plannedB = await mlxRelay.dispatch(reqB({ action: 'plan', mode: 'full', index: 0, expected: storyBMes }));
    await mlxRelay.dispatch(reqB({ action: 'speak', token: plannedB.token, part: 0 }));
    const jobsBeforeCacheBlend = mlxJobs.length;
    await mlxRelay.dispatch(reqB({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card: elenaCard },
        card: elenaCard,
        directions: 'Warm cached blend',
        blendFrom: { kind: 'narrator' },
    }));
    assert.equal(mlxJobs.length - jobsBeforeCacheBlend, 1, 'cached narrator must blend without re-synthesizing narrator');
    assert.equal(mlxJobs[jobsBeforeCacheBlend].anchorByte, 0x24);

    // Blend from legacy player preset, temp speaker, and explicit preset id
    for (const [blendFrom, expectedByte] of [
        [{ kind: 'player' }, 0x14],
        [{ kind: 'temp', id: maraId }, 0x24],
        [{ kind: 'preset', id: 'NarrPreset' }, 0x13],
    ]) {
        const idx = mlxJobs.length;
        await mlxRelay.dispatch(reqA({
            action: 'preview',
            target: { kind: 'card', scope: 'story', card: elenaCard },
            card: elenaCard,
            directions: 'Blend check',
            blendFrom,
        }));
        assert.equal(mlxJobs[idx].anchorByte, expectedByte, `blendFrom ${blendFrom.kind} must supply expected anchor WAV`);
    }
});

test('Voice backend gates: StagedPool/cancelPreview discard + cross-user guard, withBreath WAV sizes, worker readBoundedBuffer overflow, and describeVoiceOption', async (t) => {
    const { StagedPool, StoryVoices } = await import('../server/relay/voice/session.mjs');
    const { withBreath, validateWav } = await import('../server/relay/voice/presets.mjs');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');
    const { describeVoiceOption } = await import('../shared/lib/voice-traits.js');

    // 1. StagedPool + StoryVoices.cancelPreview discard by ticket, tickets, batchId, and cross-user guard (session.mjs:730-740)
    {
        const pool = new StagedPool();
        const mkBuf = (byte) => makePcmWav({ frames: 2400, fillByte: byte });
        const svAlice = new StoryVoices({
            stage: pool,
            scope: { user: 'alice', ctxKey: 'story-shared', tryId: '' },
            render: async () => mkBuf(0x11),
        });
        const svBob = new StoryVoices({
            stage: pool,
            scope: { user: 'bob', ctxKey: 'story-shared', tryId: '' },
            render: async () => mkBuf(0x22),
        });
        t.after(() => { svAlice.close(); svBob.close(); pool.close(); });

        const bufA1 = mkBuf(0x11);
        const bufA2 = mkBuf(0x12);
        const bufA3 = mkBuf(0x13);
        const bufA4 = mkBuf(0x14);
        const bufA5 = mkBuf(0x15);
        const bufB1 = mkBuf(0x21);
        const bufB2 = mkBuf(0x22);

        const a1 = pool.put({ user: 'alice', ctxKey: 'story-shared', batchId: 'batch-1', audio: bufA1 });
        const a2 = pool.put({ user: 'alice', ctxKey: 'story-shared', batchId: 'batch-1', audio: bufA2 });
        const a3 = pool.put({ user: 'alice', ctxKey: 'story-shared', batchId: 'batch-2', audio: bufA3 });
        const a4 = pool.put({ user: 'alice', ctxKey: 'story-shared', batchId: 'batch-3', audio: bufA4 });
        const a5 = pool.put({ user: 'alice', ctxKey: 'story-shared', batchId: 'batch-3', audio: bufA5 });
        const b1 = pool.put({ user: 'bob', ctxKey: 'story-shared', batchId: 'batch-1', audio: bufB1 });
        const b2 = pool.put({ user: 'bob', ctxKey: 'story-shared', batchId: 'batch-3', audio: bufB2 });

        // Cross-user guard: Alice cannot discard Bob's single ticket or tickets list
        svAlice.cancelPreview(b1.ticket);
        assert.ok(pool.get(b1.ticket, { user: 'bob' }), 'cross-user single ticket cancel must not discard Bob entry');
        svAlice.cancelPreview('', { tickets: [b1.ticket, b2.ticket] });
        assert.ok(pool.get(b1.ticket, { user: 'bob' }) && pool.get(b2.ticket, { user: 'bob' }), 'cross-user tickets[] cancel must not discard Bob entries');

        // Discard by batchId zeroes Alice's batch-1 entries only, preserving Bob's batch-1 entry
        svAlice.cancelPreview('', { batchId: 'batch-1' });
        assert.equal(pool.get(a1.ticket, { user: 'alice' }), null);
        assert.equal(pool.get(a2.ticket, { user: 'alice' }), null);
        assert.equal(bufA1.every(b => b === 0), true, 'batchId discard must zero-fill evicted audio');
        assert.equal(bufA2.every(b => b === 0), true);
        assert.ok(pool.get(b1.ticket, { user: 'bob' }), 'batchId discard must not cross user boundary');
        assert.equal(bufB1[44], 0x21);

        // Discard by single ticket
        svAlice.cancelPreview(a3.ticket);
        assert.equal(pool.get(a3.ticket, { user: 'alice' }), null);
        assert.equal(bufA3.every(b => b === 0), true, 'single ticket discard must zero-fill audio');

        // Discard by tickets array (mixed with Bob's ticket to re-verify cross-user guard)
        svAlice.cancelPreview('', { tickets: [a4.ticket, a5.ticket, b2.ticket] });
        assert.equal(pool.get(a4.ticket, { user: 'alice' }), null);
        assert.equal(pool.get(a5.ticket, { user: 'alice' }), null);
        assert.equal(bufA4.every(b => b === 0), true, 'tickets[] discard must zero-fill audio');
        assert.equal(bufA5.every(b => b === 0), true);
        assert.ok(pool.get(b2.ticket, { user: 'bob' }), 'tickets[] discard must ignore other users tickets');
        assert.equal(bufB2[44], 0x22);

        // Bounded StagedPool eviction (per-context, standalone-per-user, per-user, global, and TTL reap)
        const bounded = new StagedPool({
            maxPerContext: 1,
            maxStandalonePerUser: 1,
            maxPerUser: 2,
            maxGlobal: 2,
            idleTtlMs: 1000,
        });
        t.after(() => bounded.close());
        const evCtx1 = mkBuf(0x31);
        const evCtx2 = mkBuf(0x32);
        const evStand1 = mkBuf(0x33);
        const evStand2 = mkBuf(0x34);
        const evUser3 = mkBuf(0x35);
        const evGlob = mkBuf(0x36);
        bounded.put({ user: 'alice', ctxKey: 'c1', audio: evCtx1 });
        bounded.put({ user: 'alice', ctxKey: 'c1', audio: evCtx2 });
        assert.equal(evCtx1.every(b => b === 0), true, 'maxPerContext must evict and zero oldest context entry');
        bounded.put({ user: 'alice', ctxKey: '', audio: evStand1 });
        bounded.put({ user: 'alice', ctxKey: '', audio: evStand2 });
        assert.equal(evStand1.every(b => b === 0), true, 'maxStandalonePerUser must evict and zero oldest standalone entry');
        bounded.put({ user: 'alice', ctxKey: 'c2', audio: evUser3 });
        assert.equal(evCtx2.every(b => b === 0), true, 'maxPerUser must evict and zero oldest user entry');
        bounded.put({ user: 'bob', ctxKey: 'c3', audio: evGlob });
        assert.equal(evStand2.every(b => b === 0), true, 'maxGlobal must evict and zero oldest global entry');
        assert.equal(bounded.size(), 2);
        bounded.reap(Date.now() + 2000);
        assert.equal(bounded.size(), 0, 'TTL reap must evict expired entries');
        assert.equal(evUser3.every(b => b === 0) && evGlob.every(b => b === 0), true);
    }

    // 2. withBreath WAV header, RIFF/data sizes, zero-fill hygiene, and error fallback (presets.mjs:194-206)
    {
        const plainWav = makePcmWav({ frames: 12000, fillByte: 0x22 });
        assert.equal(withBreath(plainWav, null), plainWav, 'withBreath without readBreath returns wav unchanged');

        const breathWav = makePcmWav({ frames: 4800, fillByte: 0x11 });
        const joined = withBreath(plainWav, { readBreath: () => breathWav });
        assert.doesNotThrow(() => validateWav(joined, 4 * 1024 * 1024));
        assert.equal(joined.length, 44 + 4800 * 2 + 12000 * 2);
        assert.equal(joined.toString('ascii', 0, 4), 'RIFF');
        assert.equal(joined.toString('ascii', 8, 16), 'WAVEfmt ');
        assert.equal(joined.toString('ascii', 36, 40), 'data');
        assert.equal(joined.readUInt32LE(4), joined.length - 8, 'RIFF chunk size must equal joined.length - 8');
        assert.equal(joined.readUInt32LE(40), joined.length - 44, 'data chunk size must equal joined.length - 44');
        assert.equal(joined[44], 0x11);
        assert.equal(joined[44 + 9600 - 1], 0x11);
        assert.equal(joined[44 + 9600], 0x22);
        assert.equal(joined[joined.length - 1], 0x22);
        assert.equal(plainWav.every(b => b === 0), true, 'withBreath must zero-fill consumed input wav');
        assert.equal(breathWav.every(b => b === 0), true, 'withBreath must zero-fill breath buffer in finally');

        // Error fallback: oversized breath (> 48044) returns original wav intact; invalid wav still zeroes breath
        const intactWav = makePcmWav({ frames: 6000, fillByte: 0x44 });
        const tooLongBreath = makePcmWav({ frames: 30000, fillByte: 0x55 });
        const fallback1 = withBreath(intactWav, { readBreath: () => tooLongBreath });
        assert.equal(fallback1, intactWav);
        assert.equal(intactWav[44], 0x44, 'failed withBreath must not zero original wav');

        const badWav = Buffer.from('not-a-wav');
        const validBreath2 = makePcmWav({ frames: 4800, fillByte: 0x66 });
        const fallback2 = withBreath(badWav, { readBreath: () => validBreath2 });
        assert.equal(fallback2, badWav);
        assert.equal(validBreath2.every(b => b === 0), true, 'valid breath must still be zeroed when wav validation fails');
    }

    // 3. worker.mjs readBoundedBuffer overflow & fallback paths (worker.mjs:206-239, E1)
    {
        let mode = 'cl-overflow';
        let bodyCancelCalls = 0;
        let readerCancelCalls = 0;
        let readerReleaseCalls = 0;
        let lastStreamChunk = null;
        let lastAb = null;

        const fetchImpl = async (url) => {
            if (String(url).endsWith('/v1/audio/voices')) {
                if (mode === 'ab-voices-ok') {
                    const ab = Buffer.from(JSON.stringify({ voices: ['af_heart'] }), 'utf8');
                    return { ok: true, headers: new Headers(), body: null, arrayBuffer: async () => ab };
                }
                if (mode === 'ab-voices-overflow') {
                    lastAb = new Uint8Array(256 * 1024 + 32).fill(0x41).buffer;
                    return { ok: true, headers: new Headers(), body: null, arrayBuffer: async () => lastAb };
                }
                return { ok: true, headers: new Headers(), body: null, arrayBuffer: async () => Buffer.from('{"voices":[]}') };
            }
            if (mode === 'cl-overflow') {
                return {
                    ok: true,
                    headers: new Headers({ 'content-length': String(16 * 1024 * 1024 + 1) }),
                    body: { cancel: async () => { bodyCancelCalls++; } },
                };
            }
            if (mode === 'stream-overflow') {
                let reads = 0;
                const chunk1 = new Uint8Array(9 * 1024 * 1024).fill(0x55);
                lastStreamChunk = chunk1;
                return {
                    ok: true,
                    headers: new Headers(),
                    body: {
                        getReader() {
                            return {
                                async read() {
                                    reads++;
                                    if (reads === 1) return { done: false, value: chunk1 };
                                    if (reads === 2) return { done: false, value: new Uint8Array(8 * 1024 * 1024).fill(0x66) };
                                    return { done: true, value: undefined };
                                },
                                async cancel() { readerCancelCalls++; },
                                releaseLock() { readerReleaseCalls++; },
                            };
                        },
                    },
                };
            }
            if (mode === 'stream-error') {
                let reads = 0;
                const chunk1 = new Uint8Array(1024).fill(0x77);
                lastStreamChunk = chunk1;
                return {
                    ok: true,
                    headers: new Headers(),
                    body: {
                        getReader() {
                            return {
                                async read() {
                                    reads++;
                                    if (reads === 1) return { done: false, value: chunk1 };
                                    throw new Error('simulated stream reset');
                                },
                                async cancel() { readerCancelCalls++; },
                                releaseLock() { readerReleaseCalls++; },
                            };
                        },
                    },
                };
            }
            throw new Error(`Unexpected mode: ${mode}`);
        };

        const oaiWorker = createSpeechWorker(() => false, {
            backend: 'openai-tts',
            endpoint: 'http://127.0.0.1:8880',
            model: 'kokoro',
            fetchImpl,
        });
        t.after(() => oaiWorker.close());

        // 3a. Content-Length pre-reject cancels body and throws worker_audio
        mode = 'cl-overflow';
        await assert.rejects(() => oaiWorker.render({ text: 'Hello.' }), { code: 'worker_audio' });
        assert.equal(bodyCancelCalls, 1);

        // 3b. Chunked stream overflow (> 16 MiB) cancels reader, releases lock, zeroes buffered chunks
        mode = 'stream-overflow';
        readerCancelCalls = 0;
        readerReleaseCalls = 0;
        await assert.rejects(() => oaiWorker.render({ text: 'Hello.' }), { code: 'worker_audio' });
        assert.ok(readerCancelCalls >= 1, 'streaming overflow must cancel reader');
        assert.equal(readerReleaseCalls, 1, 'streaming overflow must release reader lock');
        assert.equal(lastStreamChunk[0], 0, 'buffered chunk must be zero-filled on overflow');

        // 3c. Mid-stream read error cancels reader, zeroes prior chunk, throws worker_audio
        mode = 'stream-error';
        readerCancelCalls = 0;
        await assert.rejects(() => oaiWorker.render({ text: 'Hello.' }), { code: 'worker_audio' });
        assert.ok(readerCancelCalls >= 1, 'mid-stream read error must cancel reader');
        assert.equal(lastStreamChunk[0], 0, 'buffered chunk must be zero-filled on mid-stream error');

        // 3d. Non-streaming res.arrayBuffer() fallback (valid list & > 256 KiB overflow zero-fill)
        mode = 'ab-voices-ok';
        assert.deepEqual(await oaiWorker.listVoices({ refresh: true }), ['af_heart']);
        mode = 'ab-voices-overflow';
        assert.deepEqual(await oaiWorker.listVoices({ refresh: true }), ['af_heart'], 'overflowed voice list must fall back to cached catalog');
        assert.equal(new Uint8Array(lastAb).every(b => b === 0), true, 'arrayBuffer overflow must zero-fill oversized buffer');
    }

    // 4. describeVoiceOption unit test (shared/lib/voice-traits.js:265-278)
    {
        assert.deepEqual(describeVoiceOption(''), { label: 'Default voice', tone: '' });
        assert.deepEqual(describeVoiceOption(null), { label: 'Default voice', tone: '' });
        assert.deepEqual(describeVoiceOption('   '), { label: 'Default voice', tone: '' });

        const heart = describeVoiceOption('af_heart');
        assert.match(heart.label, /^Heart /);
        assert.ok(heart.tone.length > 0);
        const onyx = describeVoiceOption('onyx');
        assert.match(onyx.label, /^Onyx /);

        // Prototype keys must not match VOICE_CATALOG
        assert.deepEqual(describeVoiceOption('toString'), { label: 'toString', tone: 'Custom server voice.' });

        // Unlisted Kokoro prefix formats human-readable group + tone
        assert.deepEqual(describeVoiceOption('jf_sakura'), {
            label: 'Sakura \u2014 Japanese female (jf_sakura)',
            tone: 'Japanese female voice.',
        });
        assert.deepEqual(describeVoiceOption('BM_arthur'), {
            label: 'Arthur \u2014 British male (BM_arthur)',
            tone: 'British male voice.',
        });

        // Unknown 2-letter prefix falls through to custom server voice
        assert.deepEqual(describeVoiceOption('xx_custom'), {
            label: 'xx_custom',
            tone: 'Custom server voice.',
        });

        // Blended and plain custom voice IDs
        assert.deepEqual(describeVoiceOption('af_heart+bf_emma(0.5)'), {
            label: 'Blend: af_heart+bf_emma(0.5)',
            tone: 'Custom blended server voice.',
        });
        assert.deepEqual(describeVoiceOption('studio-custom-1'), {
            label: 'studio-custom-1',
            tone: 'Custom server voice.',
        });
    }
});

test('B-VOICE-2: direct openai-tts renderDirectTts clamps nudged speed to [0.75, 1.35] matching playback.mjs', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-bvoice2-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(path.join(worldsDir, 'ClampBook.json'), JSON.stringify({
        entries: {
            0: { uid: 0, comment: 'Clara', depart_type: 'character', key: ['Clara'], content: 'Harbourmaster.' },
        },
    }));
    fs.writeFileSync(path.join(chatsDir, 'ClampStory.jsonl'), [
        { chat_metadata: { integrity: 'int-bv2-1', book: 'ClampBook', depart: { title: 'ClampStory' } } },
        { is_user: false, mes: '"Watch the tide," Clara said.' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const renderedJobs = [];
    const directWav = makePcmWav({ frames: 12000, fillByte: 0x31 });
    const relay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-bv2',
        tts: { storybookDir: path.join(tmp, 'no-storybook') },
        worker: {
            directTts: true,
            available: () => true,
            idleForPreview: () => true,
            render: async (job) => {
                renderedJobs.push(job);
                return Buffer.from(directWav);
            },
            pause() {},
            close() {},
        },
        catalog: () => [],
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => relay.close());

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const req = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'ClampStory', tryId: '', integrity: 'int-bv2-1', ...body },
    });
    const info = await relay.dispatch(req({ action: 'info', card: { book: 'ClampBook', uid: 0, name: 'Clara' } }));
    const card = info.target;

    // Upper bound: recipe speed 1.35 * excited nudge 1.07 = 1.4445 -> must clamp to 1.35
    await relay.dispatch(req({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card, slot: 'excited' },
        card,
        ttsVoice: 'af_heart',
        speed: 1.35,
    }));
    assert.equal(renderedJobs.at(-1).voiceHint.speed, 1.35, 'upper nudged speed must clamp to 1.35');

    // Lower bound: recipe speed 0.75 * tearful nudge 0.91 = 0.6825 -> must clamp to 0.75
    await relay.dispatch(req({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card, slot: 'tearful' },
        card,
        ttsVoice: 'af_heart',
        speed: 0.75,
    }));
    assert.equal(renderedJobs.at(-1).voiceHint.speed, 0.75, 'lower nudged speed must clamp to 0.75');

    // In-range rounding: 1.1 * 1.07 = 1.177 -> rounds to 2 decimals (1.18) matching playback.mjs
    await relay.dispatch(req({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card, slot: 'excited' },
        card,
        ttsVoice: 'af_heart',
        speed: 1.1,
    }));
    assert.equal(renderedJobs.at(-1).voiceHint.speed, 1.18, 'in-range nudged speed must round to 2 decimals');

    // Standalone player default attach with alsoSaveLibrary returns server-deduplicated libraryItem.name
    const reqStand = (body) => ({ user: { directories: dirs }, body });
    const p1 = await relay.dispatch(reqStand({ action: 'preview', target: { kind: 'player', scope: 'default' }, ttsVoice: 'af_heart', speed: 1.0 }));
    const a1 = await relay.dispatch(reqStand({ action: 'attach', target: { kind: 'player', scope: 'default' }, ticket: p1.ticket, alsoSaveLibrary: { name: 'Hero Default' } }));
    assert.equal(a1.libraryItem?.name, 'Hero Default');
    const p2 = await relay.dispatch(reqStand({ action: 'preview', target: { kind: 'player', scope: 'default' }, ttsVoice: 'af_heart', speed: 1.0 }));
    const a2 = await relay.dispatch(reqStand({ action: 'attach', target: { kind: 'player', scope: 'default' }, ticket: p2.ticket, alsoSaveLibrary: { name: 'Hero Default' } }));
    assert.equal(a2.libraryItem?.name, 'Hero Default (2)');
});

test('B-VOICE-3: studio action listen on unattached World Pack narrator plays worldRules.narrator.preset matching playback.mjs', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-bvoice3-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(path.join(worldsDir, 'PackBook.json'), JSON.stringify({ entries: {} }));

    const packRules = normalizeWorldRules({
        enabled: true,
        name: 'Preset Pack',
        narrator: { enabled: true, preset: 'PackNarr' },
    });
    const missingPresetRules = normalizeWorldRules({
        enabled: true,
        name: 'Missing Preset Pack',
        narrator: { enabled: true, preset: 'NoSuchPreset' },
    });
    fs.writeFileSync(path.join(chatsDir, 'PackStory.jsonl'), [
        { chat_metadata: { integrity: 'int-bv3-1', book: 'PackBook', depart: { title: 'PackStory', worldRules: packRules } } },
        { is_user: false, mes: 'Mist settles along the pier.' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
    fs.writeFileSync(path.join(chatsDir, 'MissingStory.jsonl'), [
        { chat_metadata: { integrity: 'int-bv3-2', book: 'PackBook', depart: { title: 'MissingStory', worldRules: missingPresetRules } } },
        { is_user: false, mes: 'Wind rattles the shutters.' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const packNarrWav = makePcmWav({ frames: 12000, fillByte: 0x41 });
    const packNarrAuditionWav = makePcmWav({ frames: 12000, fillByte: 0x42 });
    const fallbackRenderWav = makePcmWav({ frames: 12000, fillByte: 0x79 });

    let renderCalls = 0;
    let hideFromFilteredChoices = false;
    const presetEntry = {
        id: 'PackNarr',
        defaultFor: '',
        forPlayer: false,
        seed: 515,
        transcript: 'Pack narrator base.',
        read: () => Buffer.from(packNarrWav),
        readAudition: () => Buffer.from(packNarrAuditionWav),
    };
    const relay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-bv3',
        tts: { storybookDir: path.join(tmp, 'no-storybook') },
        worker: {
            available: () => true,
            idleForPreview: () => true,
            render: async () => {
                renderCalls++;
                return Buffer.from(fallbackRenderWav);
            },
            pause() {},
            close() {},
        },
        catalog: (rules) => (hideFromFilteredChoices && rules ? [] : [presetEntry]),
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => relay.close());

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const reqPack = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'PackStory', tryId: '', integrity: 'int-bv3-1', ...body },
    });
    const reqMissing = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'MissingStory', tryId: '', integrity: 'int-bv3-2', ...body },
    });

    // 1. Unattached World Pack narrator with preset plays catalog preset without calling ctx.render
    const listenRes = await relay.dispatch(reqPack({ action: 'listen', target: { kind: 'narrator', scope: 'story' } }));
    assert.equal(renderCalls, 0, 'unattached World Pack narrator preset must not fall back to ctx.render');
    assert.equal(Buffer.from(listenRes.wav, 'base64').equals(packNarrAuditionWav), true, 'must play World Pack narrator preset audition WAV');

    // 2. Falls back to allChoices when filtered choices omit the preset (matching playback.mjs findChoice)
    hideFromFilteredChoices = true;
    const allChoicesRes = await relay.dispatch(reqPack({ action: 'listen', target: { kind: 'narrator', scope: 'story' } }));
    assert.equal(renderCalls, 0);
    assert.equal(Buffer.from(allChoicesRes.wav, 'base64').equals(packNarrAuditionWav), true, 'must resolve World Pack narrator preset via allChoices');
    hideFromFilteredChoices = false;

    // 3. Unknown preset ID falls back gracefully to ctx.render without throwing
    const missingRes = await relay.dispatch(reqMissing({ action: 'listen', target: { kind: 'narrator', scope: 'story' } }));
    assert.equal(renderCalls, 1);
    assert.equal(Buffer.from(missingRes.wav, 'base64').equals(fallbackRenderWav), true);

    // 4. Story-level narratorPreset override wins over worldRules.narrator.preset (matching playback.mjs precedence)
    await relay.dispatch(reqPack({ action: 'settings', narratorPreset: 'warm-modern' }));
    const overrideRes = await relay.dispatch(reqPack({ action: 'listen', target: { kind: 'narrator', scope: 'story' } }));
    assert.equal(renderCalls, 2);
    assert.equal(Buffer.from(overrideRes.wav, 'base64').equals(fallbackRenderWav), true);
});

test('Tier 1 voice perf: retryCast gating (unnamed speaker / Try vs GPU-busy skip & pause abort) and voice-audio recast guard', async (t) => {
    const { createVoiceAudio } = await import('../web/js/voice-audio.js');
    const { installFakeAudioEnv } = await import('./lib/fixtures.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-t1-cast-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });

    fs.writeFileSync(path.join(worldsDir, 'CastBook.json'), JSON.stringify({
        entries: {
            0: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'], content: 'Harbourmaster.' },
            1: { uid: 1, comment: 'Marcus', depart_type: 'character', key: ['Marcus'], content: 'Watchman.' },
        },
    }));
    const unresolvedMes = 'Elena and Marcus stand on the foggy pier as a distant figure approaches.\n\n"Who is out there?"';
    fs.writeFileSync(path.join(chatsDir, 'CastStory.jsonl'), [
        { chat_metadata: { integrity: 'int-t1-cast', book: 'CastBook', depart: { title: 'CastStory' } } },
        { is_user: false, is_system: false, mes: unresolvedMes },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    let engineCalls = 0;
    let engineBusy = false;
    let holdComplete = null;
    const fakeEngine = {
        backend: 'koboldcpp',
        get busy() { return engineBusy; },
        modelName: async () => 'Qwen3-32B',
        modelProps: async () => ({ chat_template: '<|im_start|>{{content}}<|im_end|>' }),
        async complete({ signal }) {
            engineCalls++;
            if (holdComplete) {
                return await new Promise((resolve, reject) => {
                    const release = holdComplete;
                    holdComplete = null;
                    release();
                    signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
                });
            }
            return new Response(JSON.stringify({ choices: [{ text: '{"1":null}' }] }), { status: 200 });
        },
    };
    const tinyWav = makePcmWav({ frames: 2400, fillByte: 0x11 });
    const fakeWorker = {
        available: () => true,
        idleForPreview: () => true,
        render: async () => Buffer.from(tinyWav),
        pause() {},
        close() {},
    };
    const memory = createMemoryStore();
    const relay = createVoiceRelay({
        memory,
        userKey: () => 'u-t1',
        engine: fakeEngine,
        tts: { root: path.join(tmp, 'no-apple') },
        worker: fakeWorker,
        catalog: () => [],
    });
    t.after(() => relay.close());

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const req = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'CastStory', tryId: '', integrity: 'int-t1-cast', ...body },
    });

    // 1. Completed LLM cast returning null for an unnamed speaker -> retryCast must be falsy
    const unnamedPlan = await relay.dispatch(req({ action: 'plan', mode: 'dialogue', index: 0, expected: unresolvedMes }));
    assert.equal(engineCalls, 1);
    assert.equal(unnamedPlan.casting, 'unresolved');
    assert.equal(Boolean(unnamedPlan.retryCast), false, 'completed unnamed-speaker cast must NOT set retryCast');

    // 2. Custom castImpl completing with null on idle GPU -> retryCast must also be falsy
    const nullCastRelay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-t1',
        tts: { root: path.join(tmp, 'no-apple') },
        worker: fakeWorker,
        catalog: () => [],
        cast: async () => null,
    });
    t.after(() => nullCastRelay.close());
    const nullCastPlan = await nullCastRelay.dispatch(req({ action: 'plan', mode: 'dialogue', index: 0, expected: unresolvedMes }));
    assert.equal(nullCastPlan.casting, 'unresolved');
    assert.equal(Boolean(nullCastPlan.retryCast), false, 'completed null castImpl on idle GPU must NOT set retryCast');

    // 3. GPU-busy skipped cast (engine.busy = true skips castWithLlm) -> retryCast must be true
    engineBusy = true;
    const callsBeforeSkip = engineCalls;
    const busySkipPlan = await relay.dispatch(req({ action: 'plan', mode: 'dialogue', index: 0, expected: unresolvedMes }));
    assert.equal(engineCalls, callsBeforeSkip, 'busy GPU must skip engine.complete');
    assert.equal(busySkipPlan.casting, 'unresolved');
    assert.equal(busySkipPlan.retryCast, true, 'GPU-busy skipped cast must set retryCast: true');

    // 4. Try session with unresolved dialogue (even while GPU is busy) -> retryCast must NEVER be true
    const tryStory = memory.create('u-t1', {
        file: 'Depart Try retry-cast',
        avatar: 'Narrator.png',
        book: 'Chat Book Depart Try retry-cast',
        isolated: true,
    });
    memory.saveChat('u-t1', tryStory, [
        { chat_metadata: { integrity: 'int-try-rc', book: tryStory.book, depart: { tryId: tryStory.id, isolate: true } } },
        { is_user: false, is_system: false, mes: unresolvedMes },
    ]);
    memory.putBook('u-t1', tryStory, tryStory.book, { entries: {} });
    const tryPlan = await relay.dispatch({
        user: { directories: dirs },
        body: {
            avatar: 'Narrator.png', file: tryStory.file, tryId: tryStory.id, integrity: 'int-try-rc',
            action: 'plan', mode: 'dialogue', index: 0, expected: unresolvedMes,
        },
    });
    assert.equal(tryPlan.casting, 'unresolved');
    assert.equal(Boolean(tryPlan.retryCast), false, 'Try must NEVER set retryCast');

    // 5. In-flight cast aborted by relay.pause() (GPU unload) -> retryCast must be true
    engineBusy = false;
    let startedResolve;
    const startedP = new Promise(r => { startedResolve = r; });
    holdComplete = startedResolve;
    const pausePlanP = relay.dispatch(req({ action: 'plan', mode: 'dialogue', index: 0, expected: unresolvedMes }));
    await startedP;
    relay.pause();
    const pausePlan = await pausePlanP;
    assert.equal(pausePlan.casting, 'unresolved');
    assert.equal(pausePlan.retryCast, true, 'cast aborted by pause/GPU unload must set retryCast: true');

    // 6. Client voice-audio.js gates delayed recast strictly on Boolean(plan.retryCast)
    const audioEnv = installFakeAudioEnv({ initialState: 'running', autoEndMs: 5, withAudioSession: false });
    try {
        const owner = { avatar: 'Narrator.png', file: 'CastStory', tryId: '', integrity: 'int-t1-cast' };
        const wavB64 = Buffer.from(tinyWav).toString('base64');

        // 6a. modelBusy() is true during Auto-Read onStorySaved, but plan.retryCast is absent -> 1 plan call, 0 voice_recast
        let planCallsA = 0;
        const eventsA = [];
        const audioA = createVoiceAudio({
            current: () => owner,
            same: (o) => o === owner,
            message: () => ({ mes: unresolvedMes }),
            modelBusy: () => true,
            report: (code) => eventsA.push(code),
            request: async (_o, fields) => {
                if (fields.action === 'plan') {
                    planCallsA++;
                    return {
                        token: 'tok-a', count: 1, hasPlayer: false, joins: [],
                        parts: [{ kind: 'narrator', label: 'Narrator' }], casting: 'unresolved',
                    };
                }
                return { wav: wavB64 };
            },
        });
        await audioA.read(0, false);
        assert.equal(planCallsA, 1, 'voice-audio must NOT fire a duplicate plan call when retryCast is falsy');
        assert.equal(eventsA.includes('voice_recast'), false, 'voice_recast must NOT fire without plan.retryCast');

        // 6b. plan.retryCast === true while modelBusy() clears -> waits, reports voice_recast, and retries plan once
        let planCallsB = 0;
        let clientBusy = true;
        const eventsB = [];
        const audioB = createVoiceAudio({
            current: () => owner,
            same: (o) => o === owner,
            message: () => ({ mes: unresolvedMes }),
            modelBusy: () => clientBusy,
            report: (code) => eventsB.push(code),
            request: async (_o, fields) => {
                if (fields.action === 'plan') {
                    planCallsB++;
                    if (planCallsB === 1) {
                        setTimeout(() => { clientBusy = false; }, 25);
                        return {
                            token: 'tok-b1', count: 1, hasPlayer: false, joins: [],
                            parts: [{ kind: 'narrator', label: 'Narrator' }], casting: 'unresolved', retryCast: true,
                        };
                    }
                    return {
                        token: 'tok-b2', count: 1, hasPlayer: false, joins: [],
                        parts: [{ kind: 'character', label: 'Elena' }], casting: 'assigned', evidence: 'inferred',
                    };
                }
                return { wav: wavB64 };
            },
        });
        await audioB.read(0, false);
        assert.equal(planCallsB, 2, 'voice-audio must retry plan once when plan.retryCast is true');
        assert.equal(eventsB.includes('voice_recast'), true, 'voice_recast must fire when plan.retryCast is true');
    } finally {
        audioEnv.restore();
    }
});

test('Tier 1 voice perf: 0 design() calls on 5-slot Delivery Takes & existingRec+directions, plus anchorProfile omitted on design_only', async (t) => {
    // 1. synthesisRequest omits anchorProfile/anchorTranscript/anchorBlend on mode === 'design_only'
    const britRecipe = newRecipe(voiceFields(null, 'A polite British lady.', 'southern English'));
    const normalReq = synthesisRequest(britRecipe);
    assert.equal(normalReq.anchorProfile, 'southern-english-f');
    assert.ok(normalReq.anchorTranscript);
    assert.equal(typeof normalReq.anchorBlend, 'number');

    const designOnlyReq = synthesisRequest(britRecipe, null, undefined, { mode: 'design_only', directions: 'Soft whisper' });
    assert.equal(designOnlyReq.mode, 'design_only');
    assert.equal(designOnlyReq.anchorProfile, undefined, 'design_only must omit anchorProfile');
    assert.equal(designOnlyReq.anchorTranscript, undefined, 'design_only must omit anchorTranscript');
    assert.equal(designOnlyReq.anchorBlend, undefined, 'design_only must omit anchorBlend');

    // 2. Studio 5-slot Delivery Takes & existingRec+directions skip LLM design() completely
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-t1-studio-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(path.join(worldsDir, 'StudioBook.json'), JSON.stringify({
        entries: {
            0: { uid: 0, comment: 'Clara', depart_type: 'character', key: ['Clara'], content: 'A sharp British harbourmaster.' },
            1: { uid: 1, comment: 'Bram', depart_type: 'character', key: ['Bram'], content: 'A quiet Scottish smith.' },
        },
    }));
    fs.writeFileSync(path.join(chatsDir, 'StudioStory.jsonl'), [
        { chat_metadata: { integrity: 'int-t1-studio', book: 'StudioBook', depart: { title: 'StudioStory' } } },
        { is_user: false, is_system: false, mes: '"Steady now," Clara said.' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    let inferCalls = 0;
    const renderJobs = [];
    const wav = makePcmWav({ frames: 12000, fillByte: 0x22 });
    const relay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-studio-t1',
        tts: { storybookDir: path.join(tmp, 'no-storybook') },
        worker: {
            available: () => true,
            idleForPreview: () => true,
            render: async (job) => {
                renderJobs.push({ mode: job.mode, hasAnchor: Boolean(job.design_anchor), hasAnchorProfile: Boolean(job.anchorProfile) });
                return Buffer.from(wav);
            },
            pause() {},
            close() {},
        },
        catalog: () => [],
        infer: async () => { inferCalls++; return { accent: 'southern English', register: 'feminine' }; },
        cast: async () => null,
    });
    t.after(() => relay.close());

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    const req = (body) => ({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'StudioStory', tryId: '', integrity: 'int-t1-studio', ...body },
    });

    const claraInfo = await relay.dispatch(req({ action: 'info', card: { book: 'StudioBook', uid: 0, name: 'Clara' } }));
    const bramInfo = await relay.dispatch(req({ action: 'info', card: { book: 'StudioBook', uid: 1, name: 'Bram' } }));
    const claraCard = claraInfo.target;
    const bramCard = bramInfo.target;

    // Initial voice creation for Clara (no existingRec) -> calls infer once, then attach to establish existingRec
    const initPrev = await relay.dispatch(req({
        action: 'preview', target: { kind: 'card', scope: 'story', card: claraCard }, card: claraCard,
        traits: { accent: 'southern English', age: 'adult', register: 'feminine', pitch: 'mid', texture: 'clear', pace: 'conversational', tone: 'warm' },
    }));
    await relay.dispatch(req({
        action: 'attach', target: { kind: 'card', scope: 'story', card: claraCard }, card: claraCard, ticket: initPrev.ticket,
    }));

    inferCalls = 0;
    renderJobs.length = 0;

    // 2a. 5-slot Delivery Takes (phase: 'design') -> 0 design()/infer() calls and 0 anchor payloads
    for (const slot of ['whisper', 'angry', 'excited', 'tearful', 'tender']) {
        await relay.dispatch(req({
            action: 'preview',
            target: { kind: 'card', scope: 'story', card: claraCard, slot },
            card: claraCard,
            phase: 'design',
            directions: `Expressive ${slot} delivery`,
        }));
    }
    assert.equal(inferCalls, 0, '5-slot Delivery Takes must trigger 0 LLM design() calls');
    assert.equal(renderJobs.length, 5);
    assert.equal(renderJobs.every(j => j.mode === 'design_only' && !j.hasAnchor && !j.hasAnchorProfile), true,
        'design_only Delivery Takes must never attach anchorProfile or design_anchor');

    // 2b. 3-take Voice Studio regeneration with existingRec + directions (both explicit tuning and bare preview) -> 0 design() calls
    for (let i = 0; i < 3; i++) {
        await relay.dispatch(req({
            action: 'preview',
            target: { kind: 'card', scope: 'story', card: claraCard },
            card: claraCard,
            vtlShift: 1.0,
            language: 'english',
            temperature: 0.82,
            directions: 'Warm, crisp harbourmaster voice',
            keepSiblings: i > 0,
        }));
    }
    await relay.dispatch(req({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card: claraCard },
        card: claraCard,
        directions: 'Warm, steady voice',
    }));
    assert.equal(inferCalls, 0, 'existingRec + directions must trigger 0 LLM design() calls');

    // 2c. Brand-new character (Bram, no existingRec, no slot, no explicit traits) still calls design()/infer()
    await relay.dispatch(req({
        action: 'preview',
        target: { kind: 'card', scope: 'story', card: bramCard },
        card: bramCard,
        vtlShift: 1.0,
    }));
    assert.equal(inferCalls, 1, 'new character without existingRec/slot/traits must still invoke LLM design()');
});

test('Tier 1 voice perf: turns.mjs isRemote stamp, prepareAudio remote MLX warmup & brief wait, and Part 1 <= 160 char cap', async (t) => {
    const { Readable } = await import('node:stream');
    const { createTurnRelay } = await import('../server/relay/turns.mjs');
    const { speechChunks } = await import('../server/relay/voice/script.mjs');

    // 1. turns.mjs stamps isRemote on job.audio for remote vs local turns
    const seenAudioTurns = [];
    let routeIsRemote = true;
    const makeStreamEngine = () => ({
        isRemote: routeIsRemote,
        async complete() {
            const sse = 'data: {"choices":[{"delta":{"content":"The lantern flickers."}}]}\n\ndata: [DONE]\n\n';
            return { ok: true, status: 200, body: Readable.from([Buffer.from(sse)]) };
        },
    });
    const fakeLlm = {
        routeEpoch: 1,
        resolve: () => ({ ok: true, mode: routeIsRemote ? 'api' : 'local', isRemote: routeIsRemote, engine: makeStreamEngine(), model: 'test-m', routeEpoch: 1 }),
    };
    const turnRelay = createTurnRelay({
        llm: fakeLlm,
        userKey: () => 'u-turn',
        memory: createMemoryStore(),
        audioAhead: async (turn, chunks) => {
            if (!chunks) seenAudioTurns.push({ id: turn.id, isRemote: turn.isRemote });
        },
    });
    t.after(() => turnRelay.shutdown());

    const routes = new Map();
    turnRelay.registerRoutes({
        post(p, fn) { routes.set(`POST ${p}`, fn); },
        get(p, fn) { routes.set(`GET ${p}`, fn); },
    });
    const runStart = (id, apiType) => new Promise((resolve) => {
        const res = {
            headersSent: false,
            statusCode: 200,
            set() { return this; },
            status(c) { this.statusCode = c; return this; },
            type() { return this; },
            flushHeaders() { this.headersSent = true; },
            write() {},
            send() { resolve(this.statusCode); },
            json() { resolve(this.statusCode); },
            sendStatus(c) { this.statusCode = c; resolve(c); },
            end() { resolve(this.statusCode); },
            on() {},
        };
        const body = apiType === 'remote-api'
            ? { api_type: 'remote-api', stream: true, messages: [{ role: 'user', content: 'Go.' }] }
            : { api_type: 'koboldcpp', stream: true, prompt: 'Go.' };
        routes.get('POST /start')({
            query: { id, avatar: 'Narrator.png', chat: 'Story1', device: 'd1', len: '2', type: 'normal' },
            headers: { 'x-depart-read': 'full' },
            body,
            user: { profile: { handle: 'u-turn', role: 'admin' } },
        }, res);
    });
    routeIsRemote = true;
    await runStart('turn_remote_1', 'remote-api');
    routeIsRemote = false;
    await runStart('turn_local_1', 'koboldcpp');
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(seenAudioTurns, [
        { id: 'turn_remote_1', isRemote: true },
        { id: 'turn_local_1', isRemote: false },
    ], 'turns.mjs must stamp isRemote accurately on job.audio');

    // 2. prepareAudio: remote MLX warmup passes AbortSignal, local passes undefined, and turn.id waits briefly while door.active drains
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-t1-prep-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const chatsDir = path.join(tmp, 'chats', 'Narrator');
    const worldsDir = path.join(tmp, 'worlds');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(path.join(worldsDir, 'PrepBook.json'), JSON.stringify({ entries: {} }));
    fs.writeFileSync(path.join(chatsDir, 'PrepStory.jsonl'), [
        { chat_metadata: { integrity: 'int-t1-prep', book: 'PrepBook', depart: { title: 'PrepStory' } } },
        { is_user: false, is_system: false, mes: 'Mist hangs over the harbour.' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const sbDir = setupTempStorybook(tmp, ['narrator']);
    let gpuBusy = false;
    const idleSubs = new Set();
    const warmSignals = [];
    const preparedRenders = [];
    const wav = makePcmWav({ frames: 12000, fillByte: 0x33 });
    const prepRelay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-prep',
        tts: { storybookDir: sbDir },
        busy: () => gpuBusy,
        onIdle: (fn) => { idleSubs.add(fn); return () => idleSubs.delete(fn); },
        worker: {
            available: () => true,
            idleForPreview: () => !gpuBusy,
            onIdle: () => () => {},
            warmRuntime: (sig) => { warmSignals.push(sig); },
            render: async (job) => {
                preparedRenders.push(job.text);
                return Buffer.from(wav);
            },
            pause() {},
            close() {},
        },
        catalog: () => [],
        infer: async () => null,
        cast: async () => null,
    });
    t.after(() => prepRelay.close());

    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: worldsDir };
    await prepRelay.dispatch({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'PrepStory', tryId: '', integrity: 'int-t1-prep', action: 'settings' },
    });

    // 2a. Remote turn warmup passes combined AbortSignal; local turn passes undefined
    const remoteTurn = {
        mode: 'full', id: 'turn_rem_warm', user: 'u-prep', avatar: 'Narrator.png',
        chat: 'PrepStory', tryId: '', isRemote: true, abort: new AbortController(),
    };
    const localTurn = {
        mode: 'full', id: 'turn_loc_warm', user: 'u-prep', avatar: 'Narrator.png',
        chat: 'PrepStory', tryId: '', isRemote: false, abort: new AbortController(),
    };
    await prepRelay.prepareAudio(remoteTurn, null);
    await prepRelay.prepareAudio(localTurn, null);
    assert.equal(warmSignals.length, 2);
    assert.equal(warmSignals[0] instanceof AbortSignal, true, 'isRemote turn must pass AbortSignal to warmRuntime');
    assert.equal(warmSignals[0].aborted, false);
    remoteTurn.abort.abort();
    assert.equal(warmSignals[0].aborted, true, 'aborting remote turn must abort warmRuntime signal');
    assert.equal(warmSignals[1], undefined, 'local turn must keep import-only warmRuntime()');

    // 2b. turn.id with busy() initially true waits briefly while door.active drains instead of bailing at 0ms
    gpuBusy = true;
    const drainTurn = {
        mode: 'full', id: 'turn_drain_1', user: 'u-prep', avatar: 'Narrator.png',
        chat: 'PrepStory', tryId: '', isRemote: false, abort: new AbortController(),
    };
    const sseChunks = [Buffer.from('data: {"choices":[{"text":"Rain patters across the slate roof."}]}\n\ndata: [DONE]\n\n')];
    const prepP = prepRelay.prepareAudio(drainTurn, sseChunks);
    setTimeout(() => {
        gpuBusy = false;
        for (const fn of [...idleSubs]) fn();
    }, 35);
    await prepP;
    assert.equal(preparedRenders.length, 1, 'prepareAudio must wait briefly for draining turn and stage Part 0');
    assert.equal(preparedRenders[0], 'Rain patters across the slate roof.');

    // 2c. Cancellation aborts the brief wait immediately without waiting 1500ms
    gpuBusy = true;
    const cancelTurn = {
        mode: 'full', id: 'turn_cancel_1', user: 'u-prep', avatar: 'Narrator.png',
        chat: 'PrepStory', tryId: '', isRemote: false, abort: new AbortController(),
    };
    const t0 = Date.now();
    const cancelP = prepRelay.prepareAudio(cancelTurn, sseChunks);
    setTimeout(() => cancelTurn.abort.abort(), 20);
    await cancelP;
    assert.ok(Date.now() - t0 < 400, 'prepareAudio wait must abort immediately on cancellation');
    assert.equal(preparedRenders.length, 1);

    // 3. script.mjs speechChunks caps Part 1 re-merge at <= 160 chars after short Part 0 split
    const longPart0 = 'The harbour bell tolls softly across the black water.';
    const longTail = 'Lanterns sway above the slick cobbles as cold sea mist curls quietly between the dark timber piers and silent stone warehouses.';
    const longNext = 'Far down the empty quay, an iron latch clicks shut and steady footsteps fade slowly into the gathering harbour fog.';
    const longSpans = [
        { dialogue: false, speaker: '', text: `${longPart0} ${longTail}` },
        { dialogue: false, speaker: '', text: longNext },
    ];
    const cappedChunks = speechChunks(longSpans, 'full', new Map());
    assert.equal(cappedChunks.length, 3, 'Part 1 must NOT re-merge past 160 chars after fast-TTFA Part 0 split');
    assert.equal(cappedChunks[0].text, longPart0);
    assert.equal(cappedChunks[1].text, longTail);
    assert.equal(cappedChunks[2].text, longNext);
    assert.ok(cappedChunks[1].text.length <= 160, `Part 1 must stay <= 160 chars (got ${cappedChunks[1].text.length})`);

    // Shorter tail + next (<= 160 chars combined, >= 255 with Part 0 before split) still re-merges cleanly
    const shortPart0 = 'The old brass harbour bell tolls softly and steadily across the dark wind-rippled water beneath the stone archway.';
    const shortTail = 'Lanterns sway gently above the wet timber pier as sea mist drifts along the quay.';
    const shortNext = 'Far down the shore, an iron latch clicks shut in the quiet evening dusk.';
    const shortSpans = [
        { dialogue: false, speaker: '', text: `${shortPart0} ${shortTail}` },
        { dialogue: false, speaker: '', text: shortNext },
    ];
    const mergedChunks = speechChunks(shortSpans, 'full', new Map());
    assert.equal(mergedChunks.length, 2, 'Short tail + next within <= 160 chars should still re-merge into Part 1');
    assert.equal(mergedChunks[0].text, shortPart0);
    assert.equal(mergedChunks[1].text, `${shortTail} ${shortNext}`);
    assert.ok(mergedChunks[1].text.length <= 160, `Merged Part 1 must be <= 160 chars (got ${mergedChunks[1].text.length})`);
});

test('Wave 1 T1-6: prepareAudio stages narrator Part 0 on Auto-Read Say turns in Silent-MC stories', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-t16-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dirs = { root: tmp, chats: path.join(tmp, 'chats'), worlds: path.join(tmp, 'worlds') };
    fs.mkdirSync(path.join(dirs.chats, 'Narrator'), { recursive: true });
    fs.mkdirSync(dirs.worlds, { recursive: true });
    const integrity = 't16-silent-mc-1';
    const storyPath = path.join(dirs.chats, 'Narrator', 'SayStory.jsonl');
    fs.writeFileSync(storyPath, [
        { chat_metadata: { integrity, depart: { title: 'SayStory' } } },
        { is_user: false, is_system: false, mes: 'The harbor bell rings.' },
        { is_user: true, is_system: false, mes: '> You say "Where did the ferry go?"' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');

    const sbDir = setupTempStorybook(tmp, ['narrator']);
    const renderedTexts = [];
    const relay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'u-t16',
        tts: { storybookDir: sbDir },
        worker: {
            available: () => true,
            idleForPreview: () => true,
            render: async (job) => { renderedTexts.push(job.text); return makePcmWav({ frames: 1200 }); },
            pause() {},
            close() {},
        },
        catalog: () => [],
    });
    t.after(() => relay.close());

    // Open context with settings call so owner exists (no player voice attached, no user playerDefault, no forPlayer preset)
    await relay.dispatch({
        user: { directories: dirs },
        body: { avatar: 'Narrator.png', file: 'SayStory', tryId: '', integrity, action: 'settings' },
    });
    const turn = {
        mode: 'full', id: 't16_turn_1', user: 'u-t16', avatar: 'Narrator.png',
        chat: 'SayStory', tryId: '', isRemote: false, abort: new AbortController(),
    };
    const sse = [Buffer.from('data: {"choices":[{"text":"The watchman points across the misty pier."}]}\n\ndata: [DONE]\n\n')];
    await relay.prepareAudio(turn, sse);
    assert.equal(renderedTexts.length, 1, 'T1-6: Silent-MC Say turn must stage narrator Part 0 instead of bailing on unconfigured Say');
    assert.equal(renderedTexts[0], 'The watchman points across the misty pier.');
});

test('Wave 2 T2-4 & T2-5: tail-only speechContext parsing and role-epithet skip of LLM cast when zero named NPCs are present', async () => {
    const { speechContext } = await import('../server/relay/voice/playback.mjs');
    const { parsePassage, startAttribution } = await import('../server/relay/voice/script.mjs');

    // 1. T2-4: speechContext(jsonl, { tail: 3 }) preserves total length & skips JSON.parse on earlier lines
    const lines = [
        '{BROKEN_HEADER_NOT_PARSED_WHEN_TAIL_ONLY',
        '{BROKEN_LINE_1_NOT_PARSED',
        JSON.stringify({ is_user: false, mes: 'Line two.' }),
        JSON.stringify({ is_user: true, mes: '> You look around.' }),
        JSON.stringify({ is_user: false, mes: 'Line four.' }),
    ].join('\n');
    const tail = speechContext(lines, { tail: 3 });
    assert.equal(tail.length, 5, 'T2-4: sparse tail array must preserve exact total length');
    assert.equal(tail[0], undefined, 'T2-4: lines before tail window must remain unparsed');
    assert.equal(tail[1], undefined);
    assert.equal(tail[2].mes, 'Line two.');
    assert.equal(tail[4].mes, 'Line four.');

    // 2. T2-5: explicit 3rd-person role epithet with zero named NPCs in passage skips LLM infer(["You"])
    const rows = [
        { book: 'World', key: 'k-elena', entry: { uid: 0, comment: 'Elena', depart_type: 'character', key: ['Elena'] } },
    ];
    const prose = 'You step up to the counter. The old man says, "Room is two silver."';
    const parts = parsePassage(prose, null);
    const attr = startAttribution(parts, {
        rows, defaults: [], player: true, scene: { active: [], prior: new Map() }, worldRules: null,
    });
    let inferCalls = 0;
    await attr.finish(async () => { inferCalls++; return { 1: 'You' }; }, '');
    assert.equal(inferCalls, 0, 'T2-5: role-epithet passage with zero named NPCs must skip castWithLlm(["You"])');
    const quotes = attr.spans.filter(s => s.dialogue);
    assert.equal(quotes.length, 1);
    assert.equal(quotes[0].speaker, 'old man', 'T2-5: explicit role epithet speaker must be preserved');
});
