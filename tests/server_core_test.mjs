/**
 * Depart Server Core Integration Tests.
 * Covers HTTP CRUD, optimistic locks, Try isolation, Gate, CSRF/CSP, memory/KV cache,
 * backup helper, and single-roundtrip Library/Helper/Pre-read endpoints.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { writePngCard } from '../server/util.mjs';
import { forkMetadata } from '../shared/lib/memory.js';
import { createKvBorrowCache } from '../server/relay/memory-cache.mjs';
import { createMemoryStore } from '../server/relay/memory.mjs';
import { startFakeKobold, startTestServer, rawHttpReq, createStandaloneScheduler, createTinyPng } from './lib/fixtures.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));

test('standalone server: full CRUD, optimistic locks, Try write blocking, native Importer, in-process prompt & Relay Try flow', async t => {
    const kcpp = await startFakeKobold();
    t.after(() => kcpp.close());
    const { srv, base: BASE, post } = await startTestServer(t, {
        prefix: 'dep-s1-',
        makeOptions: (tmp) => {
            const pwFile = path.join(tmp, '.kcpp-pw');
            fs.writeFileSync(pwFile, 'test-admin-pw', { mode: 0o600 });
            return { kcppPort: kcpp.port, adminPasswordFile: pwFile };
        },
    });

    // 1. Health, PWA shell, shared ES modules, and Relay ping
    const ping = await (await fetch(`${BASE}/api/ping`)).json();
    assert.equal(ping.ok, true);
    assert.equal(ping.standalone, true);
    const rping = await (await fetch(`${BASE}/api/relay/ping`)).json();
    assert.equal(rping.ok, true);
    assert.equal(rping.version, 5);
    assert.equal((await fetch(`${BASE}/`)).status, 200);
    assert.equal((await fetch(`${BASE}/shared/prompt-builder.mjs`)).status, 200);

    // 2. Characters CRUD + PNG V2/V3 card round-trip
    const cCreate = await (await post('/api/characters/create', {
        name: 'Depart Narrator',
        description: 'Second-person interactive fiction narrator.',
    })).json();
    assert.equal(cCreate.ok, true);
    assert.equal(cCreate.avatar, 'Depart Narrator.png');

    const lib0 = await (await fetch(`${BASE}/api/stories`)).json();
    assert.equal(lib0.characters.length, 1);
    assert.equal(lib0.characters[0].name, 'Depart Narrator');

    await post('/api/characters/edit', { avatar_url: 'Depart Narrator.png', chat: 'Harbour' });
    const cGot = await (await post('/api/characters/get', { avatar_url: 'Depart Narrator.png' })).json();
    assert.equal(cGot.chat, 'Harbour');
    assert.equal((await fetch(`${BASE}/characters/Depart%20Narrator.png`)).status, 200);

    // 3. Stories CRUD + optimistic lock + Try write rejection + search + rename + delete
    const chatLines = [
        { user_name: 'Alex', character_name: 'Depart Narrator', chat_metadata: { integrity: 'i-1', book: 'Chat Book Harbour', depart: { title: 'Harbour Mist' } } },
        { is_user: false, mes: 'The brass harbour bell rang twice through the silver fog.', send_date: '2026-12-18' },
    ];
    const saveRes = await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'Harbour', chat: chatLines });
    assert.equal(saveRes.status, 200);
    const stamp1 = saveRes.headers.get('x-depart-stamp');
    assert.ok(stamp1);

    const getRes = await post('/api/chats/get', { avatar_url: 'Depart Narrator.png', file_name: 'Harbour' });
    assert.equal(getRes.headers.get('x-depart-stamp'), stamp1);
    assert.equal((await getRes.json()).length, 2);

    // Optimistic lock mismatch -> 409
    const staleRes = await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'Harbour', chat: chatLines }, { 'X-Depart-If-Stamp': 'wrong-stamp' });
    assert.equal(staleRes.status, 409);

    // Try payload must NEVER hit disk -> 409
    const tryLeak = [
        { chat_metadata: { depart: { tryId: 'try-999', forkOf: { temporary: true } } } },
        { is_user: false, mes: 'Secret Try text' },
    ];
    const leakRes = await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'LeakTry', chat: tryLeak });
    assert.equal(leakRes.status, 409);
    assert.equal(fs.existsSync(path.join(srv.userDirs.chats, 'Depart Narrator', 'LeakTry.jsonl')), false);

    // Search + list via canonical /api/stories endpoints
    const lib1 = await (await fetch(`${BASE}/api/stories`)).json();
    assert.equal(lib1.stories.length, 1);
    assert.equal(lib1.stories[0].count, 1);
    const searchRes = await (await post('/api/stories/search', { avatar_url: 'Depart Narrator.png', query: 'silver fog' })).json();
    assert.equal(searchRes.length, 1);
    assert.equal(searchRes[0].file_name, 'Harbour.jsonl');

    // Rename & delete a throwaway story
    await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'TempOne', chat: chatLines });
    const ren = await post('/api/chats/rename', { avatar_url: 'Depart Narrator.png', original_file: 'TempOne', renamed_file: 'TempTwo' });
    assert.equal(ren.status, 200);
    assert.equal(fs.existsSync(path.join(srv.userDirs.chats, 'Depart Narrator', 'TempTwo.jsonl')), true);
    const del = await post('/api/chats/delete', { avatar_url: 'Depart Narrator.png', file_name: 'TempTwo' });
    assert.equal(del.status, 200);
    assert.equal(fs.existsSync(path.join(srv.userDirs.chats, 'Depart Narrator', 'TempTwo.jsonl')), false);

    // 4. Story Cards / World Info CRUD + book stamp lock + Try rejection
    const bookData = {
        entries: {
            1: { uid: 1, comment: 'Eva', depart_type: 'character', key: ['Eva'], content: 'Harbour cartographer.', order: 100 },
        },
    };
    const bookSave = await post('/api/books/edit', { name: 'Chat Book Harbour', data: bookData });
    assert.equal(bookSave.status, 200);
    const bookStamp = bookSave.headers.get('x-depart-book-stamp');
    assert.ok(bookStamp);

    const bookStale = await post('/api/books/edit', { name: 'Chat Book Harbour', data: bookData }, { 'X-Depart-Book-Stamp': 'bad-stamp' });
    assert.equal(bookStale.status, 409);

    const tryBookBlock = await post('/api/books/edit', { name: 'Chat Book Depart Try 12345678-1234-1234-1234-1234567890ab', data: bookData });
    assert.equal(tryBookBlock.status, 409);

    // 5. Flat Settings CRUD + pictureCardsRevision HTTP 409 conflict guard
    await post('/api/settings/save', {
        length: 'medium', pictureCards: [{ id: 'p1' }], pictureCardsRevision: 'rev-1',
    });
    const staleSettings = await post('/api/settings/save', {
        length: 'long', pictureCards: [], pictureCardsRevision: 'rev-old',
    });
    assert.equal(staleSettings.status, 409);
    const staleBody = await staleSettings.json();
    assert.equal(staleBody.revision, 'rev-1');
    assert.equal(staleBody.pictureCards.length, 1);
    const gotSettings = (await (await post('/api/settings/get', {})).json()).settings;
    assert.equal(gotSettings.length, 'medium');
    assert.equal(gotSettings.pictureCards.length, 1);

    // 5b. Intentional Picture Card CAS update (matching pictureCardsBaseRevision) must persist & strip base field
    const casOk = await post('/api/settings/save', {
        length: 'long', pictureCards: [{ id: 'p1' }, { id: 'p2' }], pictureCardsBaseRevision: 'rev-1', pictureCardsRevision: 'rev-2',
    });
    assert.equal(casOk.status, 200);
    const afterCas = (await (await post('/api/settings/get', {})).json()).settings;
    assert.equal(afterCas.length, 'long');
    assert.equal(afterCas.pictureCards.length, 2);
    assert.equal(afterCas.pictureCardsRevision, 'rev-2');
    assert.equal('pictureCardsBaseRevision' in afterCas, false);

    // 6. Images static serving (no-store) + safe delete + traversal refusal
    const imgDir = path.join(srv.userDirs.userImages, 'Depart Narrator');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'depart-1.jpg'), Buffer.from('FAKEJPG'));
    const imgRes = await fetch(`${BASE}/user/images/Depart%20Narrator/depart-1.jpg`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('cache-control'), 'no-store');
    assert.equal((await post('/api/images/delete', { path: '../../settings.json' })).status, 403);
    assert.equal((await post('/api/images/delete', { path: 'user/images/Depart Narrator/depart-1.jpg' })).status, 200);
    assert.equal(fs.existsSync(path.join(imgDir, 'depart-1.jpg')), false);

    // 7. Native Importer (story auto-dedupe, book, PNG character, Try block)
    const impStory = await (await post('/api/import/story', {
        avatar_url: 'Depart Narrator.png',
        file_name: 'Harbour',
        content: chatLines.map(l => JSON.stringify(l)).join('\n'),
    })).json();
    assert.equal(impStory.ok, true);
    assert.equal(impStory.file_name, 'Harbour (2).jsonl');

    const impBook = await (await post('/api/import/book', { name: 'Imported Lore', data: bookData })).json();
    assert.equal(impBook.ok, true);
    assert.equal(impBook.entries, 1);

    const pngB64 = writePngCard({ name: 'Captain Pip', description: 'Cheerful sprite captain.' }).toString('base64');
    const impChar = await (await post('/api/import/character', { pngBase64: pngB64 })).json();
    assert.equal(impChar.ok, true);
    assert.equal(impChar.avatar, 'Captain Pip.png');

    // 9. Private Try end-to-end: memory/create -> in-process build-prompt -> Relay /start stream -> Discard!
    const createdTry = await (await post('/api/relay/memory/create', {
        avatar: 'Depart Narrator.png',
        file: 'Harbour - Try 1',
        book: 'Chat Book Harbour Try',
        isolated: true,
        protocol: 5,
    })).json();
    assert.ok(createdTry.id, JSON.stringify(createdTry));

    const tryChat = [
        { chat_metadata: { integrity: 'try-int', book: 'Chat Book Harbour Try', depart: { tryId: createdTry.id, forkOf: { temporary: true }, isolate: true, essentials: 'Secret Try goal.' } } },
        { is_user: false, mes: 'Eva leans against the weathered pier.' },
        { is_user: true, mes: '> You whisper the secret passphrase to Eva.' },
    ];
    const saveTryRes = await post('/api/relay/memory/chats/save', {
        avatar_url: 'Depart Narrator.png', file_name: 'Harbour - Try 1', tryId: createdTry.id, chat: tryChat,
    });
    assert.equal(saveTryRes.status, 200);
    const saveTryBook = await post('/api/relay/memory/books/edit', {
        avatar_url: 'Depart Narrator.png', file: 'Harbour - Try 1', tryId: createdTry.id,
        name: 'Chat Book Harbour Try', data: bookData,
    });
    assert.equal(saveTryBook.status, 200);

    // Build full Gemma 4 prompt in-process on the host from Try RAM (zero disk reads/writes for Try!)
    const builtRes = await post('/api/depart/build-prompt', {
        tryId: createdTry.id,
        modelName: 'glistening-gem-31b-v2.2.gguf',
        character: { name: 'Depart Narrator' },
        user: 'Alex',
    });
    assert.equal(builtRes.status, 200);
    const built = await builtRes.json();
    assert.equal(built.gemma4, true);
    assert.equal(built.params.depart_try_id, createdTry.id);
    assert.match(built.params.prompt, /Harbour cartographer\./);
    assert.match(built.params.prompt, /Secret Try goal\./);

    // Stream the Try turn through Relay /start -> Engine Front Door -> Fake KoboldCpp
    const turnRes = await post(
        `/api/relay/start?id=s1tryturn01&avatar=${encodeURIComponent('Depart Narrator.png')}&chat=${encodeURIComponent('Harbour - Try 1')}&type=normal&len=2`,
        built.params,
    );
    assert.equal(turnRes.status, 200);
    const sseText = await turnRes.text();
    assert.match(sseText, /The harbour lantern /);
    assert.match(sseText, /burns bright\./);

    // Discard Try and verify zero Try files exist anywhere on disk + KV wipe ran
    const disc = await post('/api/relay/delete-fork', {
        avatar: 'Depart Narrator.png', file: 'Harbour - Try 1', tryId: createdTry.id, temporary: true,
    });
    assert.equal(disc.status, 200);
    assert.ok(kcpp.requests.some(r => r.url === '/api/v1/generate' && r.body?.prompt === '\n'), 'neutral KV wipe must run on Try discard');
    assert.equal(fs.existsSync(path.join(srv.userDirs.chats, 'Depart Narrator', 'Harbour - Try 1.jsonl')), false);
    assert.equal(fs.existsSync(path.join(srv.userDirs.worlds, 'Chat Book Harbour Try.json')), false);

    // Props endpoint proxies KoboldCpp n_ctx
    const props = await (await post('/api/backends/text-completions/props', {})).json();
    assert.equal(props.default_generation_settings.n_ctx, 32768);
});

test('Depart Gate: supports multi-port HTTPS origin (:8443 -> hostname rpId) and read-only seedStatePath', async t => {
    const seedData = {
        version: 1,
        userId: 'user-seed-1',
        idleMinutes: 60,
        passwordLogin: false,
        owner: null,
        credentials: [{ id: 'cred-1', alg: -7, jwk: {}, signCount: 0, transports: ['internal'], created: 1, lastUsed: null, label: 'iPhone' }],
        sessions: [{ tokenHash: 'live-session-must-not-be-copied', created: Date.now(), lastActive: Date.now(), kind: 'passkey' }],
    };
    let previewPath;
    const { srv } = await startTestServer(t, {
        prefix: 'dep-gate-multi-',
        makeOptions: (tmp) => {
            const seedPath = path.join(tmp, 'state.json');
            previewPath = path.join(tmp, 'state-preview.json');
            fs.writeFileSync(seedPath, JSON.stringify(seedData, null, 2), { mode: 0o600 });
            return {
                disableRelay: true,
                gate: { enabled: true, separateProcess: false, port: 0, hosts: ['depart.local.test'], statePath: previewPath, seedStatePath: seedPath },
            };
        },
    });

    // Seeded preview state MUST migrate v1 -> v2, copy credentials/settings, strip live sessions, and leave seedPath untouched
    const seeded = JSON.parse(fs.readFileSync(previewPath, 'utf8'));
    assert.equal(seeded.version, 2);
    assert.equal(seeded.accounts.length, 1);
    assert.equal(seeded.accounts[0].id, 'user-seed-1', 'v1 userId must be preserved as account.id for existing Face ID passkeys');
    assert.equal(seeded.accounts[0].handle, 'default-user');
    assert.equal(seeded.accounts[0].credentials.length, 1);
    assert.equal(seeded.accounts[0].credentials[0].id, 'cred-1');
    assert.equal(seeded.accounts[0].idleMinutes, 60);
    assert.equal(srv.getGate().store.sessions.length, 0, 'Live sessions must NEVER be copied from seed state');

    const gatePort = srv.getGate().server.address().port;
    const reqJson = async (method, p, headers, body = null) => {
        const res = await rawHttpReq(gatePort, method, p, headers, body);
        let json = null;
        try { json = JSON.parse(res.text); } catch { /* ignore */ }
        return { status: res.status, json };
    };

    // Port :8443 matches allowlisted hostname AND returns hostname-only rpId for WebAuthn
    const opts = await reqJson('POST', '/__gate/auth/options', {
        host: 'depart.local.test:8443',
        origin: 'https://depart.local.test:8443',
        'content-type': 'application/json',
    }, '{}');
    assert.equal(opts.status, 200);
    assert.equal(opts.json.rpId, 'depart.local.test');
    assert.equal(opts.json.allowCredentials[0].id, 'cred-1');

    // Wrong origin port MUST be rejected with 403
    const badOrigin = await reqJson('POST', '/__gate/auth/options', {
        host: 'depart.local.test:8443',
        origin: 'https://depart.local.test',
        'content-type': 'application/json',
    }, '{}');
    assert.equal(badOrigin.status, 403);
});

test('server security & lifecycle: Host/Origin CSRF, CSP, scrubbed errors, kept-Try book edits, saved depart_chat, clean keep-alive close', async t => {
    const { srv, port, rawReq } = await startTestServer(t, { prefix: 'dep-harden-', disableRelay: true });

    // 1. Security headers & CSP on normal response
    const ping = await rawReq('GET', '/api/ping', { host: `127.0.0.1:${port}` });
    assert.equal(ping.status, 200);
    assert.match(ping.headers['content-security-policy'] || '', /default-src 'self'/);
    assert.equal(ping.headers['x-frame-options'], 'DENY');
    assert.equal(ping.headers['x-content-type-options'], 'nosniff');

    // 2. DNS rebinding Host header blocked with 403
    const rebind = await rawReq('GET', '/api/ping', { host: 'evil.example:8000' });
    assert.equal(rebind.status, 403);

    // 3. Cross-site Origin / Sec-Fetch-Site POST blocked with 403
    const crossSite = await rawReq('POST', '/api/settings/get', {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
    }, '{}');
    assert.equal(crossSite.status, 403);

    const sfs = await rawReq('POST', '/api/settings/get', {
        host: `127.0.0.1:${port}`,
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
    }, '{}');
    assert.equal(sfs.status, 403);

    // 4. Malformed JSON returns scrubbed 400 with zero stack trace or body leak
    const badJson = await rawReq('POST', '/api/settings/save', {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
    }, '{"secret_prose_canary":');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.text.includes('secret_prose_canary'), false);
    assert.equal(badJson.text.includes('SyntaxError'), false);

    // 5. Try settings save blocked with 409
    const trySet = await rawReq('POST', '/api/settings/save', {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        'x-depart-try': '1',
    }, JSON.stringify({ length: 'short' }));
    assert.equal(trySet.status, 409);

    // 6. Kept Try book editable once persisted on disk, while new Try book creation remains 409
    const tryBookName = 'Chat Book Depart Try 12345678-1234-1234-1234-1234567890ab';
    const newTryBook = await rawReq('POST', '/api/books/edit', {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
    }, JSON.stringify({ name: tryBookName, data: { entries: {} } }));
    assert.equal(newTryBook.status, 409);
    // Simulate Keep persisting the Try book to worlds/
    fs.mkdirSync(srv.userDirs.worlds, { recursive: true });
    fs.writeFileSync(path.join(srv.userDirs.worlds, `${tryBookName}.json`), JSON.stringify({ entries: {} }));
    const editKeptBook = await rawReq('POST', '/api/books/edit', {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
    }, JSON.stringify({ name: tryBookName, data: { entries: { 0: { uid: 0, comment: 'Clara', key: ['Clara'], content: 'Keeper' } } } }));
    assert.equal(editKeptBook.status, 200);

    // 7. Saved story /api/depart/build-prompt stamps depart_chat & depart_avatar (enables Speculative Continue & KV borrow)
    const built = await rawReq('POST', '/api/depart/build-prompt', {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
    }, JSON.stringify({
        avatar: 'Depart Narrator.png',
        file: 'Saved Story',
        chat: [{ is_user: false, mes: 'Rain taps the lantern.' }],
        chatMetadata: { depart: { title: 'Saved Story', isolate: true } },
    }));
    assert.equal(built.status, 200);
    const builtJson = JSON.parse(built.text);
    assert.equal(builtJson.params.depart_chat, 'Saved Story');
    assert.equal(builtJson.params.depart_avatar, 'Depart Narrator.png');
    assert.equal(builtJson.params.depart_try_id, undefined);

    // 8. Clean close even while a persistent HTTP/1.1 keep-alive socket is open
    const keepAgent = new http.Agent({ keepAlive: true });
    await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/ping', agent: keepAgent }, res => {
            res.resume();
            res.on('end', resolve);
        }).on('error', reject);
    });
    const t0 = Date.now();
    await srv.close();
    keepAgent.destroy();
    assert.ok(Date.now() - t0 < 2000, 'srv.close() must not hang on idle keep-alive sockets');
});

test('relay speed & reliability: promptToken + omitted chat, pre-read, keyed abort, Try token isolation, cached chats summary, and forkMetadata', async (t) => {
    const fakeKcpp = await startFakeKobold({
        completionText: (body) => (body?.max_tokens === 1 ? '.' : '<think>internal</think>Clean helper summary.'),
    });
    t.after(() => fakeKcpp.close());
    const { srv, base, postJson: post } = await startTestServer(t, {
        prefix: 'dep-relay-speed-',
        makeOptions: (tmp) => {
            const pwFile = path.join(tmp, '.kcpp-admin-password');
            fs.writeFileSync(pwFile, 'test-admin-secret\n', { mode: 0o600 });
            return { kcppPort: fakeKcpp.port, adminPasswordFile: pwFile };
        },
    });

    // 1. Seed a saved story + Chat Book with a voice card
    await post('/api/characters/create', { name: 'Depart Narrator', description: 'Narrator.' });
    await post('/api/books/edit', {
        name: 'Chat Book Harbour',
        data: {
            entries: {
                0: { uid: 0, comment: 'Clara', key: ['Clara'], content: 'Harbourmaster.', depart_voice: 'warm alto', depart_personality: 'sharp' },
            },
        },
    });
    const longProse = 'Clara raises the brass lantern over the pier. ' + 'Salt wind curls around the pilings while distant harbour bells chime across the dark water. '.repeat(26);
    const storyLines = [
        {
            user_name: 'Alex',
            character_name: 'Depart Narrator',
            chat_metadata: {
                integrity: 'int-harbour-1',
                book: 'Chat Book Harbour',
                depart: {
                    title: 'Harbour Lights',
                    essentials: 'Misty pier at midnight.',
                    memories: [{ summary: 'Big old summary should be trimmed from chat list.' }],
                    isolate: true,
                    lastPlayedAt: 1700000000000,
                },
            },
        },
        { name: 'Depart Narrator', is_user: false, is_system: false, mes: longProse },
        { name: 'Alex', is_user: true, is_system: false, mes: '> You step onto the wet planks.' },
    ];
    const saveRes = await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'Harbour', chat: storyLines });
    assert.equal(saveRes.status, 200);

    // 2. GET /api/stories returns compact cached summary without heavy memories bloat
    const list1Res = await fetch(`${base}/api/stories`);
    assert.equal(list1Res.status, 200);
    const list1 = await list1Res.json();
    assert.equal(list1.stories.length, 1);
    assert.equal(list1.stories[0].count, 2);
    assert.equal(list1.stories[0].title, 'Harbour Lights');
    assert.equal(list1.stories[0].memories, undefined, 'heavy memories must be trimmed from story list');

    // 3. /api/depart/build-prompt with omitted chat/chatMetadata/voiceCards/cardNames + usePromptToken: true
    const built = await post('/api/depart/build-prompt', {
        avatar: 'Depart Narrator.png',
        file: 'Harbour',
        generationType: 'normal',
        modelName: 'glistening-gem-31b-v2.2',
        usePromptToken: true,
    });
    assert.equal(built.status, 200);
    assert.ok(built.data.promptToken?.startsWith('pt_'), 'should return opaque promptToken');
    assert.equal(built.data.params.prompt, undefined, 'compiled prompt must stay on Mac when usePromptToken is true');
    assert.equal(built.data.params.depart_prompt_token, built.data.promptToken);

    // 4. Relay /start resolves depart_prompt_token back to exact prompt and streams reply from fake KoboldCpp
    const startRes = await fetch(`${base}/api/relay/start?id=turnTok01&avatar=Depart%20Narrator.png&chat=Harbour&type=normal&len=2&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(built.data.params),
    });
    assert.equal(startRes.status, 200);
    const sseText = await startRes.text();
    assert.ok(sseText.includes('The harbour lantern'), 'Relay /start must resolve promptToken and stream reply');
    const lastComp = [...fakeKcpp.requests].reverse().find(r => r.url === '/v1/completions');
    assert.ok(lastComp?.body?.prompt?.includes('Clara raises the brass lantern'), 'Resolved prompt sent to KoboldCpp must contain story prose');
    assert.equal(lastComp?.body?.depart_prompt_token, undefined, 'depart_prompt_token must be stripped before reaching KoboldCpp');

    // 5. /api/depart/pre-read resolves promptToken in-process (max_tokens: 1) and stays strictly read-only on disk
    const stampBeforePre = (await (await fetch(`${base}/api/relay/chat-stamp?avatar=Depart%20Narrator.png&file=Harbour`)).json()).stamp;
    const preCountBefore = fakeKcpp.requests.filter(r => r.url === '/v1/completions').length;
    const preRes = await fetch(`${base}/api/depart/pre-read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            promptToken: built.data.promptToken,
            lastStoryText: '> You step onto the wet planks.',
            avatar: 'Depart Narrator.png',
            file: 'Harbour',
        }),
    });
    assert.equal(preRes.status, 204);
    const preComps = fakeKcpp.requests.filter(r => r.url === '/v1/completions');
    assert.equal(preComps.length, preCountBefore + 1);
    assert.equal(preComps.at(-1).body.max_tokens, 1);
    const stampAfterPre = (await (await fetch(`${base}/api/relay/chat-stamp?avatar=Depart%20Narrator.png&file=Harbour`)).json()).stamp;
    assert.equal(stampAfterPre, stampBeforePre, '/api/depart/pre-read must stay read-only and never mutate story files');

    // 5b. POST /api/depart/helper executes server-side raw completion and strips <think> reasoning
    const helperRes = await post('/api/depart/helper', {
        avatar: 'Depart Narrator.png',
        file: 'Harbour',
        systemPrompt: 'Summarize briefly.',
        prompt: 'What is on the pier?',
        maxTokens: 120,
    });
    assert.equal(helperRes.status, 200);
    assert.equal(helperRes.data.text, 'Clean helper summary.');

    // 6. In-process engine gateway injects server-only genkey into unkeyed abort (fixes 5s Stop lag!)
    const abortRes = await srv.getRelay().engine.abort();
    assert.equal(abortRes.status, 200);
    const abortReq = [...fakeKcpp.requests].reverse().find(r => r.url === '/api/extra/abort');
    assert.ok(typeof abortReq?.body?.genkey === 'string' && abortReq.body.genkey.length >= 16, 'engine gateway must inject server-only genkey on /api/extra/abort');

    // 7. Private Try: forkMetadata produces valid temporary Try metadata, promptToken works for Try, and discard wipes both token & Try cache!
    const tryFile = 'Depart Try relay-uuid';
    const tryBook = 'Chat Book Depart Try relay-uuid';
    const created = await post('/api/relay/memory/create', {
        avatar: 'Depart Narrator.png', file: tryFile, parent: 'Harbour', book: tryBook, isolated: true, protocol: 5,
    });
    assert.equal(created.status, 200);
    const tryId = created.data.id;

    const tryLines = structuredClone(storyLines);
    const { metadata } = forkMetadata(tryLines[0].chat_metadata, {
        index: 1,
        total: 2,
        parentId: 'Harbour',
        parentTitle: 'Harbour Lights',
        title: 'Harbour Lights — Try',
        rootTitle: 'Harbour Lights',
        integrity: 'int-try-relay',
        temporary: true,
    });
    metadata.book = tryBook;
    metadata.depart.tryId = tryId;
    metadata.depart.isolate = true;
    tryLines[0].chat_metadata = metadata;

    const trySave = await post('/api/relay/memory/chats/save', {
        avatar_url: 'Depart Narrator.png', file_name: tryFile, tryId, chat: tryLines,
    });
    assert.equal(trySave.status, 200, 'forkMetadata must produce valid temporary Try metadata accepted by /memory/chats/save');

    const tryBuilt = await post('/api/depart/build-prompt', {
        avatar: 'Depart Narrator.png',
        file: tryFile,
        tryId,
        generationType: 'normal',
        usePromptToken: true,
    });
    assert.equal(tryBuilt.status, 200);
    const tryToken = tryBuilt.data.promptToken;
    assert.ok(tryToken?.startsWith('pt_'));
    const heldTry = srv.getRelay().memory.byId('default-user', tryId);
    assert.ok(heldTry.tokenCache?.size > 0, 'Try should use ephemeral per-Try hash tokenCache');

    // Saved story MUST NOT be able to resolve a Try's promptToken!
    const crossScope = await fetch(`${base}/api/relay/start?id=turnCross1&avatar=Depart%20Narrator.png&chat=Harbour&type=normal&len=2&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...tryBuilt.data.params, depart_try_id: undefined, depart_chat: 'Harbour' }),
    });
    assert.equal(crossScope.status, 410, 'Saved story must never resolve a Private Try promptToken');

    // Discarding the Try wipes tokenCache AND invalidates the Try's promptToken synchronously
    const discarded = await post('/api/relay/delete-fork', {
        avatar: 'Depart Narrator.png', file: tryFile, tryId, temporary: true,
    });
    assert.equal(discarded.status, 200);
    assert.equal(heldTry.tokenCache.size, 0, 'memory.drop() must wipe per-Try tokenCache');
    assert.equal(srv.getRelay().turns.resolvePrompt(tryToken, { user: 'default-user', avatar: 'Depart Narrator.png', chat: tryFile, tryId }), null, 'Try discard must purge Try promptToken');
});

test('memory-cache: modular KV-slot borrowing accepts any model, honors profile opt-out, and circuit-breaks unsupported save_state', async (t) => {
    const kvCache = createKvBorrowCache();
    t.after(() => kvCache.reset());

    // Any model (existing or brand-new) borrows cleanly when KoboldCpp check_state reports a valid empty bank
    for (const modelName of [
        'koboldcpp/glistening-gem-31b-v2.2',
        'koboldcpp/Qwen3.6-27B-UD-Q6_K_XL',
        'koboldcpp/Midnight-Velvet-32B-Q5_K_M',
        'koboldcpp/Llama-4-Scout-17B-Q6_K',
        'koboldcpp/DeepSeek-R2-Distill-32B',
    ]) {
        let slotSaved = false;
        let gens = 5;
        let restored = false;
        let cleared = false;
        const kcpp = async (url) => {
            if (url === '/api/extra/perf') return { ok: true, json: { idle: true, queue: 0, quiet: true, total_gens: gens } };
            if (url === '/api/v1/model') return { ok: true, json: { result: modelName } };
            if (url === '/api/admin/check_state') {
                return {
                    ok: true,
                    json: {
                        success: true,
                        old_states: [{ tokens: slotSaved ? 4096 : 0, size: slotSaved ? 256 * 1024 * 1024 : 0 }],
                        new_tokens: 4096,
                        new_state_size: 256 * 1024 * 1024,
                    },
                };
            }
            if (url === '/api/admin/save_state') { slotSaved = true; return { ok: true, json: { success: true, new_tokens: 4096, new_state_size: 256 * 1024 * 1024 } }; }
            if (url === '/api/admin/load_state') { restored = true; return { ok: true, json: { success: true, new_tokens: 4096 } }; }
            if (url === '/api/admin/clear_state') { slotSaved = false; cleared = true; return { ok: true, json: { success: true } }; }
            return { ok: false, json: null };
        };
        const finish = await kvCache.borrow(kcpp, async () => 16, () => true);
        assert.equal(typeof finish, 'function', `${modelName} should borrow KV slot`);
        gens++;
        const ok = await finish(true);
        assert.equal(ok, true, `${modelName} should restore & clear KV slot cleanly`);
        assert.equal(restored, true);
        assert.equal(cleared, true);
    }

    // Opting out a specific model in model-profiles.json skips save_state without touching KoboldCpp slots
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-mod-prof-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const profilePath = path.join(tmp, 'profiles.json');
    fs.writeFileSync(profilePath, JSON.stringify({
        defaults: { kvBorrow: true },
        models: [{ name: 'No-KV SSM', match: '^mamba-ssm', kvBorrow: false }],
    }));
    let optOutSaved = false;
    const optedOut = await kvCache.borrow(async (url) => {
        if (url === '/api/extra/perf') return { ok: true, json: { idle: true, queue: 0, quiet: true, total_gens: 1 } };
        if (url === '/api/v1/model') return { ok: true, json: { result: 'koboldcpp/mamba-ssm-24b-Q4' } };
        if (url === '/api/admin/save_state') optOutSaved = true;
        return { ok: true, json: { success: true, old_states: [{ tokens: 0, size: 0 }], new_tokens: 4096, new_state_size: 128 * 1024 * 1024 } };
    }, async () => 16, () => true, null, { profilePath });
    assert.equal(optedOut, null);
    assert.equal(optOutSaved, false);

    // Runtime circuit-breaker: repeated save_state refusals disable borrowing for that model until reset
    let failSaveCalls = 0;
    const failingKcpp = async (url) => {
        if (url === '/api/extra/perf') return { ok: true, json: { idle: true, queue: 0, quiet: true, total_gens: 2 } };
        if (url === '/api/v1/model') return { ok: true, json: { result: 'koboldcpp/hybrid-ssm-test-9b' } };
        if (url === '/api/admin/check_state') return { ok: true, json: { success: true, old_states: [{ tokens: 0, size: 0 }], new_tokens: 4096, new_state_size: 64 * 1024 * 1024 } };
        if (url === '/api/admin/save_state') { failSaveCalls++; return { ok: true, json: { success: false } }; }
        return { ok: false, json: null };
    };
    assert.equal(await kvCache.borrow(failingKcpp, async () => 16, () => true), null);
    assert.equal(await kvCache.borrow(failingKcpp, async () => 16, () => true), null);
    assert.equal(await kvCache.borrow(failingKcpp, async () => 16, () => true), null);
    assert.equal(failSaveCalls, 2, 'circuit breaker must stop retrying save_state after 2 consecutive refusals');
});

test('memory.mjs: idle TTL reaps forgotten Tries, zeroes picture buffers, respects touch() and skips busy Tries', () => {
    const store = createMemoryStore({ stories: 6, pictureBytes: 1024 * 1024, totalBytes: 10 * 1024 * 1024, idleTtlMs: 60_000 });
    const oldTry = store.create('u1', { file: 'Depart Try old', avatar: 'A.png', isolated: true });
    const activeTry = store.create('u1', { file: 'Depart Try active', avatar: 'A.png', isolated: true });
    const busyTry = store.create('u1', { file: 'Depart Try busy', avatar: 'A.png', isolated: true });

    const picBuf = Buffer.from([1, 2, 3, 4, 5, 6]);
    store.putPicture('u1', oldTry, 'p1.jpg', picBuf);
    oldTry.tokenCache = new Map([['h1', 42]]);

    const base = Date.now();
    oldTry.lastTouched = base - 120_000;
    busyTry.lastTouched = base - 120_000;
    store.touch(activeTry, base - 10_000);

    const reaped = store.reapExpired({
        now: base,
        isBusy: (_u, s) => s.id === busyTry.id,
    });
    assert.equal(reaped.length, 1);
    assert.equal(reaped[0].id, oldTry.id);
    assert.equal(store.byId('u1', oldTry.id), null, 'expired Try must be removed');
    assert.ok(picBuf.every(b => b === 0), 'reaped Try picture Buffer must be zeroed in RAM');
    assert.equal(oldTry.tokenCache.size, 0, 'reaped Try tokenCache must be cleared');
    assert.ok(store.byId('u1', activeTry.id), 'recently touched Try must survive');
    assert.ok(store.byId('u1', busyTry.id), 'busy Try must never be reaped');
});

test('encrypted local backup script (macOS shell helper): AES-256-GCM + scrypt DPBK03 backup, verify, wrong-key fail, and restore in /tmp', () => {
    if (process.platform !== 'darwin') return;
    const script = path.resolve(TESTS_DIR, '../scripts/Backup_Depart.command');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-bak-test-'));
    try {
        const srcData = path.join(tmp, 'data.noindex');
        const bakDir = path.join(tmp, 'backups');
        const restoreDir = path.join(tmp, 'restored');
        const passGood = path.join(tmp, 'pass-good');
        const passBad = path.join(tmp, 'pass-bad');

        fs.mkdirSync(path.join(srcData, 'chats', 'Depart Narrator'), { recursive: true });
        fs.mkdirSync(path.join(srcData, 'worlds'), { recursive: true });
        fs.mkdirSync(path.join(srcData, 'world-rules-packs'), { recursive: true });

        const canary = 'SECRET_STORY_CANARY_99812';
        fs.writeFileSync(path.join(srcData, 'chats', 'Depart Narrator', 'TestStory.jsonl'), JSON.stringify({ mes: canary }) + '\n');
        fs.writeFileSync(path.join(srcData, 'worlds', 'Chat Book TestStory.json'), JSON.stringify({ entries: { 0: { comment: 'Warden' } } }));
        fs.writeFileSync(path.join(srcData, 'settings.json'), JSON.stringify({ theme: 'grimoire' }));
        fs.writeFileSync(path.join(srcData, 'ignored.tmp'), 'should-be-excluded');
        fs.writeFileSync(passGood, 'correct-horse-battery-staple', { mode: 0o600 });
        fs.writeFileSync(passBad, 'wrong-passphrase-1234', { mode: 0o600 });

        // 1. Create encrypted snapshot
        const createRes = spawnSync(script, ['--data', srcData, '--dest', bakDir, '--passphrase-file', passGood], { encoding: 'utf8' });
        assert.equal(createRes.status, 0, `backup failed: ${createRes.stderr || createRes.stdout}`);
        const archives = fs.readdirSync(bakDir).filter(f => f.endsWith('.departbak'));
        assert.equal(archives.length, 1);
        const archive = path.join(bakDir, archives[0]);

        // 2. Output is 0600 and strictly encrypted (zero plaintext canary!)
        const st = fs.statSync(archive);
        assert.equal(st.mode & 0o077, 0, 'Backup archive must be 0600 (no group/other access)');
        const rawBytes = fs.readFileSync(archive);
        assert.equal(rawBytes.includes(Buffer.from(canary)), false, 'Encrypted archive must not contain plaintext');

        // 3. --verify passes with good key and fails with wrong key
        const verifyGood = spawnSync(script, ['--verify', archive, '--passphrase-file', passGood], { encoding: 'utf8' });
        assert.equal(verifyGood.status, 0, `verify good failed: ${verifyGood.stderr}`);
        const verifyBad = spawnSync(script, ['--verify', archive, '--passphrase-file', passBad], { encoding: 'utf8' });
        assert.notEqual(verifyBad.status, 0, 'verify must fail with wrong passphrase');

        // 4. --restore refuses non-empty dir without --force, restores cleanly into empty dir
        fs.mkdirSync(restoreDir, { recursive: true });
        fs.writeFileSync(path.join(restoreDir, 'existing.txt'), 'keep');
        const refuseRes = spawnSync(script, ['--restore', archive, '--dest', restoreDir, '--passphrase-file', passGood], { encoding: 'utf8' });
        assert.notEqual(refuseRes.status, 0, 'restore must refuse non-empty dir without --force');
        fs.rmSync(restoreDir, { recursive: true, force: true });

        const restoreRes = spawnSync(script, ['--restore', archive, '--dest', restoreDir, '--passphrase-file', passGood], { encoding: 'utf8' });
        assert.equal(restoreRes.status, 0, `restore failed: ${restoreRes.stderr}`);
        assert.ok(fs.readFileSync(path.join(restoreDir, 'chats', 'Depart Narrator', 'TestStory.jsonl'), 'utf8').includes(canary));
        assert.equal(JSON.parse(fs.readFileSync(path.join(restoreDir, 'settings.json'), 'utf8')).theme, 'grimoire');
        assert.equal(fs.existsSync(path.join(restoreDir, 'ignored.tmp')), false, '*.tmp files excluded from backup');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('server regressions: direct gate status, fresh import PNG, rename syncs fork+Try, shared image protection, Try headers, and scrubbed errors', async (t) => {
    const { base, tmp, postJson: post } = await startTestServer(t, {
        prefix: 'dep-qa-reg-',
        makeOptions: (dir) => {
            const dataRoot = path.join(dir, 'data');
            const modelsDir = path.join(dir, 'models');
            fs.mkdirSync(dataRoot, { recursive: true });
            fs.mkdirSync(modelsDir, { recursive: true });
            return { kcppPort: 59997, dataRoot, modelsDir };
        },
    });
    {
        // 1. Direct loopback /__gate/status returns 200 { gate: false, locked: false }
        const gateRes = await fetch(`${base}/__gate/status`);
        assert.equal(gateRes.status, 200);
        assert.deepEqual(await gateRes.json(), { gate: false, locked: false });

        // 2. Fresh-install /api/import/story auto-creates Depart Narrator.png so story is immediately discoverable
        const imp = await post('/api/import/story', {
            file_name: 'FreshImport',
            content: [
                JSON.stringify({ chat_metadata: { integrity: 'imp-1', depart: { title: 'Fresh Import' } } }),
                JSON.stringify({ name: 'Narrator', is_user: false, mes: 'The lantern glows.' }),
            ].join('\n'),
        });
        assert.equal(imp.status, 200);
        const libRes = await fetch(`${base}/api/stories`);
        assert.equal(libRes.status, 200);
        const libData = await libRes.json();
        assert.ok(libData.characters.some(c => c.avatar === 'Depart Narrator.png'), 'Fresh import must auto-create Narrator PNG');

        // 3. Rename updates title + returns new stamp + updates child fork forkOf.chat + updates Relay in-memory Try parent!
        const parentSave = await post('/api/chats/save', {
            avatar_url: 'Depart Narrator.png',
            file_name: 'ParentOrig',
            chat: [
                { chat_metadata: { integrity: 'p-1', depart: { title: 'ParentOrig' } } },
                { name: 'Narrator', is_user: false, mes: 'Harbour dusk.', extra: { media: [{ url: '/user/images/Depart Narrator/shared.jpg' }] } },
            ],
        });
        assert.equal(parentSave.status, 200);
        const forkSave = await post('/api/chats/save', {
            avatar_url: 'Depart Narrator.png',
            file_name: 'ChildFork',
            chat: [
                { chat_metadata: { integrity: 'f-1', depart: { title: 'ChildFork', forkOf: { chat: 'ParentOrig', at: 0 } } } },
                { name: 'Narrator', is_user: false, mes: 'Harbour dusk.', extra: { media: [{ url: '/user/images/Depart Narrator/shared.jpg' }] } },
            ],
        });
        assert.equal(forkSave.status, 200);
        const health = await (await fetch(`${base}/api/relay/health`)).json();
        const tryFile = `Depart Try ${crypto.randomUUID()}`;
        const tryCreate = await post('/api/relay/memory/create', {
            avatar: 'Depart Narrator.png',
            file: tryFile,
            parent: 'ParentOrig',
            isolated: true,
            protocol: health.version,
        });
        assert.equal(tryCreate.status, 200);

        const ren = await post('/api/chats/rename', {
            avatar_url: 'Depart Narrator.png',
            original_file: 'ParentOrig',
            renamed_file: 'ParentRenamed',
        });
        assert.equal(ren.status, 200);
        assert.ok(ren.data.stamp, 'Rename must return updated file stamp');
        assert.ok(ren.data.updatedForks?.ChildFork, 'Rename must return updated child fork stamp');

        const childLoaded = await post('/api/chats/get', { avatar_url: 'Depart Narrator.png', file_name: 'ChildFork' });
        assert.equal(childLoaded.data[0].chat_metadata.depart.forkOf.chat, 'ParentRenamed');
        const memListRes = await fetch(`${base}/api/relay/memory/list`);
        const memList = await memListRes.json();
        const tryRec = memList.find(t => t.id === tryCreate.data.id);
        assert.equal(tryRec?.parent, 'ParentRenamed', 'Relay in-memory Try parent must sync on parent rename');
        await post('/api/relay/delete-fork', {
            avatar: 'Depart Narrator.png',
            file: tryFile,
            tryId: tryCreate.data.id,
            temporary: true,
        });

        // 4. X-Depart-Try: 1 header rejected on all disk write/delete routes
        const tryHdr = { 'X-Depart-Try': '1' };
        assert.equal((await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'Nope', chat: [{}] }, tryHdr)).status, 409);
        assert.equal((await post('/api/chats/rename', { avatar_url: 'Depart Narrator.png', original_file: 'ParentRenamed', renamed_file: 'X' }, tryHdr)).status, 409);
        assert.equal((await post('/api/chats/delete', { avatar_url: 'Depart Narrator.png', file_name: 'ParentRenamed' }, tryHdr)).status, 409);
        assert.equal((await post('/api/images/delete', { path: '/user/images/Depart Narrator/shared.jpg' }, tryHdr)).status, 409);
        assert.equal((await post('/api/books/edit', { name: 'BookX', data: { entries: {} } }, tryHdr)).status, 409);
        assert.equal((await post('/api/depart/world-rules/packs', { id: 'try-pack', rules: { name: 'Try Pack' } }, tryHdr)).status, 403);
        const delPackTry = await fetch(`${base}/api/depart/world-rules/packs/try-pack`, { method: 'DELETE', headers: tryHdr });
        assert.equal(delPackTry.status, 403);

        // 5. Strict payload validation + scrubbed ENAMETOOLONG (zero host path leak!)
        assert.equal((await post('/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: 'Bad', chat: [null, 'x'] })).status, 400);
        assert.equal((await post('/api/import/story', { file_name: 'BadImp', content: 'null\n123\n' })).status, 400);
        assert.equal((await post('/api/books/edit', { name: 'BadBook', data: { entries: [] } })).status, 400);
        assert.equal((await post('/api/import/book', { name: 'BadImpBook', data: { entries: [] } })).status, 400);
        const longName = 'Q'.repeat(250);
        for (const [ep, body] of [
            ['/api/chats/save', { avatar_url: 'Depart Narrator.png', file_name: longName, chat: [{}] }],
            ['/api/books/edit', { name: longName, data: { entries: {} } }],
            ['/api/import/book', { name: longName, data: { entries: {} } }],
            ['/api/characters/create', { name: longName }],
        ]) {
            const r = await post(ep, body);
            assert.equal(r.status, 400, `${ep} ENAMETOOLONG must return 400`);
            assert.equal(String(r.data.error || '').includes(tmp), false, `${ep} must never leak host filesystem path`);
        }
    }
});

test('backend concurrency & safety regressions: startGuard race, sync pre-save backup, Try shared/original books & tidy fail-closed, cancelled HTTP paint, null modelName, and settings isolation', async (t) => {
    const { createFrontDoor } = await import('../server/relay/front-door.mjs');
    const { createLlmBackend } = await import('../server/relay/llm-backend.mjs');
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { createStorageState } = await import('../server/story-files.mjs');
    const { createStoryCatalog } = await import('../server/story-catalog.mjs');
    const { tidyStories } = await import('../server/relay/cleanup.mjs');
    const { createPainter } = await import('../server/relay/painter.mjs');

    // 1. Race A & Race B: concurrent Try requests share one startGuard(), and retirePrivate() mid-startGuard() awaits & ends guard
    const fakeKcpp = await startFakeKobold({ completionText: () => 'guarded reply' });
    t.after(() => fakeKcpp.close());

    let startGuardCalls = 0;
    let releaseGuard;
    let endedCount = 0;
    let abortedCount = 0;
    const makeFront = (tryActiveFn = () => true) => {
        const timing = { scrubAfter: 1000, holdMax: 5000 };
        const backend = createLlmBackend({
            host: '127.0.0.1',
            port: fakeKcpp.port,
            backend: 'koboldcpp',
            protectTries: true,
            adminPassword: () => 'pw',
            memory: async () => 16,
            isClosing: () => false,
            log: () => {},
            timing,
        });
        backend.setRestoreTarget('default');
        return createFrontDoor({
            options: {
                kcppHost: '127.0.0.1',
                kcppPort: fakeKcpp.port,
                backend: 'koboldcpp',
                protectTries: true,
                adminPassword: () => 'pw',
                tryActive: tryActiveFn,
                startGuard: async () => {
                    startGuardCalls++;
                    await new Promise(r => { releaseGuard = r; });
                    return {
                        key: `KEY${startGuardCalls}`,
                        alive: true,
                        reserved: false,
                        async abort() { abortedCount++; },
                        async end() { endedCount++; return true; },
                        async release() { return true; },
                    };
                },
            },
            backend,
            kvCache: { borrow: async () => null },
            scheduler: createStandaloneScheduler(timing),
            modelProfiles: null,
            log: () => {},
            timing,
            isClosing: () => false,
            recover: async () => true,
        });
    };

    // Race A: two concurrent requests in the same Try serialize cleanly through FIFO queue and invoke startGuard() strictly ONCE
    const frontA = makeFront();
    t.after(() => frontA.shutdownServer());
    frontA.door.listening = true;
    const ctxTry = { user: 'u1', avatar: 'A.png', chat: 'Depart Try 1', tryId: 'try-race-a' };
    const req1 = frontA.complete({ body: { prompt: 'Hello', max_tokens: 16 }, ctx: ctxTry })
        .then(async (r) => ({ status: r.status, text: await r.text() }));
    const req2 = frontA.complete({ body: { prompt: 'World', max_tokens: 16 }, ctx: ctxTry })
        .then(async (r) => ({ status: r.status, text: await r.text() }));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(startGuardCalls, 1, 'concurrent Try requests must invoke startGuard() strictly once');
    releaseGuard();
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(await frontA.retirePrivate(), true);
    assert.equal(endedCount, 1);

    // Race B: retirePrivate() called mid-startGuard() waits for startGuard() and calls guard.end() (zero detached watchdog!)
    startGuardCalls = 0;
    endedCount = 0;
    abortedCount = 0;
    const frontB = makeFront();
    t.after(() => frontB.shutdownServer());
    frontB.door.listening = true;
    const reqB = frontB.complete({ body: { prompt: 'Mid-retire', max_tokens: 16 }, ctx: ctxTry });
    await new Promise(r => setTimeout(r, 20));
    const retireP = frontB.retirePrivate();
    releaseGuard();
    const [resB, retiredOk] = await Promise.all([reqB, retireP]);
    assert.equal(resB.status, 409, 'revoked Try request must abort with 409');
    assert.equal(retiredOk, true);
    assert.equal(endedCount, 1, 'retirePrivate() mid-startGuard() must still end() the acquired guard');
    assert.equal(frontB.hasPrivateContext(), false);

    // 2. runExclusive finally must NOT trigger restoreModel() when unloaded === false and modelName() returns null
    let restoreCalls = 0;
    const deadServer = http.createServer((req, res) => {
        if (req.url === '/api/admin/reload_config') restoreCalls++;
        res.destroy(); // transient connection drop -> modelName() returns null
    });
    await new Promise(r => deadServer.listen(0, '127.0.0.1', r));
    t.after(() => {
        deadServer.closeAllConnections?.();
        return new Promise(r => deadServer.close(r));
    });
    const engine = createEngine({
        kcppPort: deadServer.address().port,
        adminPassword: () => 'pw',
        protectTries: false,
        log: () => {},
        timing: { unload: 50, load: 50, holdMax: 100, poll: 10 },
    });
    t.after(() => engine.close());
    await new Promise((resolve) => {
        let sawPhase = '';
        engine.enqueueExclusive({
            isCancelled: () => true, // cancels immediately in waitForDoorIdle before unload_model!
            onPhase: (p) => { sawPhase = p; },
            work: async () => {},
            onError: () => {},
            onFinished: () => {
                assert.notEqual(sawPhase, 'loading-narrator', 'must not enter loading-narrator when unloaded=false and modelName()===null');
                resolve();
            },
        });
    });
    assert.equal(restoreCalls, 0, 'transient modelName()===null must not call restoreModel()');

    // 3. maybeWriteBackup copies the PRE-save file synchronously before atomic overwrite
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-p1-backend-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dirs = {
        root: tmp,
        chats: path.join(tmp, 'chats'),
        worlds: path.join(tmp, 'worlds'),
        backups: path.join(tmp, 'backups'),
        userImages: path.join(tmp, 'user', 'images'),
    };
    fs.mkdirSync(path.join(dirs.chats, 'Guide'), { recursive: true });
    fs.mkdirSync(dirs.worlds, { recursive: true });
    const storyPath = path.join(dirs.chats, 'Guide', 'SyncBak.jsonl');
    fs.writeFileSync(storyPath, '{"chat_metadata":{}}\n{"mes":"PRE_SAVE_ORIGINAL"}\n');
    const storageState = createStorageState();
    storageState.maybeWriteBackup(dirs, 'Guide.png', storyPath);
    fs.writeFileSync(storyPath, '{"chat_metadata":{}}\n{"mes":"POST_SAVE_OVERWRITTEN"}\n');
    const bakFiles = fs.readdirSync(dirs.backups).filter(f => f.endsWith('.jsonl'));
    assert.equal(bakFiles.length, 1, 'backup must exist synchronously before overwrite');
    const bakBody = fs.readFileSync(path.join(dirs.backups, bakFiles[0]), 'utf8');
    assert.ok(bakBody.includes('PRE_SAVE_ORIGINAL'), 'pre-save backup must contain PRE-save content');
    assert.equal(bakBody.includes('POST_SAVE_OVERWRITTEN'), false, 'pre-save backup must never contain post-save content');

    // 4. isImageReferenced checks Try story.shared & story.originals; tidyStories fails closed on unreadable world book
    const sharedImg = 'user/images/Guide/depart-shared-ref.jpg';
    const origImg = 'user/images/Guide/depart-orig-ref.jpg';
    const fakeMemory = {
        all: () => [{
            chat: [],
            books: new Map(),
            shared: new Map([['SharedBook', { data: { entries: { 0: { depart_portrait: { url: sharedImg } } } }, base: {} }]]),
            originals: new Map([['OrigBook', { entries: { 0: { depart_portrait: { url: origImg } } } }]]),
        }],
    };
    const refCatalog = createStoryCatalog();
    assert.equal(await refCatalog.isImageReferenced(dirs, sharedImg, fakeMemory), true, 'isImageReferenced must scan Try story.shared');
    assert.equal(await refCatalog.isImageReferenced(dirs, origImg, fakeMemory), true, 'isImageReferenced must scan Try story.originals');

    const badBookDir = path.join(dirs.worlds, 'unreadable.json');
    fs.mkdirSync(badBookDir); // directory named *.json causes EISDIR on readFile -> simulates unreadable world book
    const tidyRes = await tidyStories(dirs, {}, { memory: { all: () => [] }, sanitize: s => s, isPathUnderParent: () => true });
    assert.match(String(tidyRes.skipped || ''), /world book/i, 'tidyStories must fail closed when a world book cannot be read');

    // 5. cancelling a queued HTTP paint job runs finishJob(), sets endedAt, clears items/painterRules
    let firstHttpArrived;
    const firstHttpReady = new Promise(r => { firstHttpArrived = r; });
    let releaseFirstHttp;
    const firstHttpGate = new Promise(r => { releaseFirstHttp = r; });
    const slowHttp = http.createServer(async (_req, res) => {
        firstHttpArrived?.();
        await firstHttpGate;
        const png1x1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ images: [png1x1] }));
    });
    await new Promise(r => slowHttp.listen(0, '127.0.0.1', r));
    t.after(() => {
        releaseFirstHttp?.();
        slowHttp.closeAllConnections?.();
        return new Promise(r => slowHttp.close(r));
    });
    const httpPainter = createPainter({
        provider: 'sd-webui',
        endpoint: `http://127.0.0.1:${slowHttp.address().port}`,
        unloadLlm: false,
        engine: { busy: false, backend: 'openai-compat', enqueueExclusive: () => {}, cancelQueued: () => false },
        log: () => {},
    });
    const j1 = httpPainter.start({ user: 'u1', role: 'admin', chat: 'C', avatar: 'A.png', items: [{ id: 'a', prompt: 'First', seed: 1 }], save: () => '/user/images/A/a.png' });
    const j2 = httpPainter.start({ user: 'u1', role: 'admin', chat: 'C', avatar: 'A.png', tryId: 'try-1', items: [{ id: 'b', prompt: 'Secret prompt', seed: 2 }], painterRules: { secret: true }, save: () => '/api/relay/memory/try-1/b.png' });
    await firstHttpReady;
    assert.equal(httpPainter.cancel(j2, 'u1'), true);
    const st2 = httpPainter.status(j2, 'u1');
    assert.ok(st2.endedAt > 0, 'cancelled queued HTTP paint job must set endedAt immediately');
    assert.equal(st2.phase, 'failed');
    releaseFirstHttp();
    for (let i = 0; i < 60 && !httpPainter.status(j1, 'u1')?.endedAt; i++) await new Promise(r => setTimeout(r, 15));

    // 6. settings isolation & Try loadBook: ordinary settings save succeeds after remote Picture Card rev bump, and Try build-prompt uses story.shared/originals
    const { postJson: post } = await startTestServer(t, {
        prefix: 'dep-set-iso-',
        kcppPort: fakeKcpp.port,
        protectTries: false,
    });

    const s1 = await post('/api/settings/save', { theme: 'default', pictureCards: [{ id: 'pc1', name: 'Mira', looks: 'Red cloak' }], pictureCardsRevision: 1 });
    assert.equal(s1.status, 200);
    // Another device updates Picture Cards to revision 2
    const s2 = await post('/api/settings/save', { pictureCards: [{ id: 'pc1', name: 'Mira', looks: 'Blue cloak' }], pictureCardsBaseRevision: 1, pictureCardsRevision: 2 });
    assert.equal(s2.status, 200);
    // Ordinary unrelated setting save (no pictureCards fields) MUST succeed and preserve rev 2!
    const s3 = await post('/api/settings/save', { theme: 'grimoire' });
    assert.equal(s3.status, 200, 'ordinary settings save without pictureCards fields must never 409');
    const loadedSet = (await post('/api/settings/get', {})).data;
    assert.equal(loadedSet.settings.theme, 'grimoire');
    assert.equal(loadedSet.settings.pictureCardsRevision, 2);
    assert.equal(loadedSet.settings.pictureCards[0].looks, 'Blue cloak');
    // Stale Picture Card save MUST still 409!
    const s4 = await post('/api/settings/save', { pictureCards: [], pictureCardsBaseRevision: 1, pictureCardsRevision: 2 });
    assert.equal(s4.status, 409, 'stale Picture Card save must still return 409');

    // build-prompt inside a Try reads story.shared / story.originals instead of live disk
    await post('/api/books/edit', { name: 'SharedTryBook', data: { entries: { 0: { uid: 0, comment: 'Lantern', key: ['Lantern'], content: 'DISK_V1_LORE', order: 100 } } } });
    const tryFile = `Depart Try ${crypto.randomUUID()}`;
    const tryBook = `Chat Book ${tryFile}`;
    const tc = await post('/api/relay/memory/create', { avatar: 'Depart Narrator.png', file: tryFile, book: tryBook, isolated: true, protocol: 5 });
    assert.equal(tc.status, 200);
    await post('/api/relay/memory/chats/save', {
        avatar_url: 'Depart Narrator.png',
        file_name: tryFile,
        tryId: tc.data.id,
        chat: [
            { chat_metadata: { integrity: 'p16-int', book: tryBook, depart: { title: 'P16', tryId: tc.data.id, isolate: true, extraBooks: ['SharedTryBook'], forkOf: { chat: 'Orig', temporary: true } } } },
            { is_user: false, mes: 'The Lantern flickers.' },
        ],
    });
    // First read snapshots SharedTryBook into story.originals (DISK_V1_LORE)
    const rOrig = await post('/api/relay/memory/books/get', { name: 'SharedTryBook', avatar: 'Depart Narrator.png', file: tryFile, tryId: tc.data.id });
    assert.equal(rOrig.status, 200);
    // Live disk book changes to DISK_V2_LEAK
    await post('/api/books/edit', { name: 'SharedTryBook', data: { entries: { 0: { uid: 0, comment: 'Lantern', key: ['Lantern'], content: 'DISK_V2_LEAK', order: 100 } } } });
    const builtOrig = await post('/api/depart/build-prompt', { avatar: 'Depart Narrator.png', file: tryFile, tryId: tc.data.id });
    assert.equal(builtOrig.status, 200);
    assert.match(builtOrig.data.params.prompt, /DISK_V1_LORE/, 'Try build-prompt must read frozen story.originals instead of mutated disk book');
    assert.equal(builtOrig.data.params.prompt.includes('DISK_V2_LEAK'), false, 'mutated disk book must not bleed into isolated Try');
    // Now edit shared book inside Try -> moves to story.shared
    const editShared = await post('/api/relay/memory/books/edit', {
        name: 'SharedTryBook', avatar: 'Depart Narrator.png', file: tryFile, tryId: tc.data.id, expected: 0,
        data: { entries: { 0: { uid: 0, comment: 'Lantern', key: ['Lantern'], content: 'TRY_SHARED_EDIT', order: 100 } } },
    });
    assert.equal(editShared.status, 200);
    const builtShared = await post('/api/depart/build-prompt', { avatar: 'Depart Narrator.png', file: tryFile, tryId: tc.data.id });
    assert.equal(builtShared.status, 200);
    assert.match(builtShared.data.params.prompt, /TRY_SHARED_EDIT/, 'Try build-prompt must read edited story.shared book');
});

test('Unified commitFiles & recoverCommits: atomic write/replace/rollback, non-hardlink copy recovery, and Keep parentIntegrity backfill', async (t) => {
    const { createHash } = await import('node:crypto');
    const { commitFiles, recoverCommits } = await import('../server/commit-files.mjs');
    const { moveStory } = await import('../server/storage-core.mjs');
    const { publish } = await import('../server/relay/keep.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-commit-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const sha = (buf) => createHash('sha256').update(buf).digest('hex');

    // 1. Atomic write + CAS replace success and rollback on mismatch
    const bookPath = path.join(tmp, 'worlds', 'Shared.json');
    fs.mkdirSync(path.dirname(bookPath), { recursive: true });
    fs.writeFileSync(bookPath, '{"entries":{"1":{"comment":"Old"}}}');
    const oldSha = sha(fs.readFileSync(bookPath));

    const newImg = path.join(tmp, 'user', 'images', 'Guide', 'pic-1.jpg');
    const newChat = path.join(tmp, 'chats', 'Guide', 'StoryA.jsonl');
    assert.throws(() => commitFiles(tmp, [
        { op: 'write', to: newImg, data: Buffer.from('IMG1') },
        { op: 'replace', to: bookPath, data: '{"entries":{"1":{"comment":"New"}}}', expectedSha256: 'wrong-sha', conflictError: 'CAS mismatch' },
        { op: 'write', to: newChat, data: '{"chat_metadata":{}}\n' },
    ]), /CAS mismatch/);
    assert.equal(fs.existsSync(newImg), false, 'Rollback must remove staged new image');
    assert.equal(fs.existsSync(newChat), false, 'Rollback must not leave marker chat');
    assert.equal(sha(fs.readFileSync(bookPath)), oldSha, 'Rollback must preserve original book');

    // Happy path write + replace
    commitFiles(tmp, [
        { op: 'write', to: newImg, data: Buffer.from('IMG1') },
        { op: 'replace', to: bookPath, data: '{"entries":{"1":{"comment":"New"}}}', expectedSha256: oldSha },
        { op: 'write', to: newChat, data: '{"chat_metadata":{"integrity":"par-uuid-1"}}\n' },
    ]);
    assert.equal(fs.readFileSync(newImg, 'utf8'), 'IMG1');
    assert.match(fs.readFileSync(bookPath, 'utf8'), /"New"/);
    assert.equal(fs.readdirSync(tmp).filter(n => n.startsWith('.depart-tx-')).length, 0);

    // Pre-existing identical file collision on write must reject EEXIST without deleting existing file
    assert.throws(() => commitFiles(tmp, [
        { op: 'write', to: newImg, data: Buffer.from('IMG1') },
    ]), (err) => err?.code === 'EEXIST');
    assert.equal(fs.existsSync(newImg), true, 'Pre-existing colliding file must remain untouched');

    // 2. Symlink parent escape must be rejected before creating directories
    if (process.platform !== 'win32') {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-escape-'));
        t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
        fs.symlinkSync(outside, path.join(tmp, 'escape-link'));
        assert.throws(() => commitFiles(tmp, [
            { op: 'write', to: path.join(tmp, 'escape-link', 'nested', 'evil.jsonl'), data: 'bad' },
        ]), /Invalid commit destination/);
        assert.equal(fs.existsSync(path.join(outside, 'nested')), false);
    }

    // 3. Simulated crash recovery: uncommitted non-hardlink copied move rolls back via pre-computed sha256
    const srcA = path.join(tmp, 'chats', 'Guide', 'SrcA.jsonl');
    const dstA = path.join(tmp, 'chats', 'Guide', 'DstA.jsonl');
    fs.writeFileSync(srcA, '{"chat_metadata":{"integrity":"m1"}}\n');
    fs.copyFileSync(srcA, dstA); // separate inode simulating exFAT/FUSE copy!
    const stSrc = fs.lstatSync(srcA, { bigint: true });
    const txDir1 = path.join(tmp, `.depart-tx-${'a'.repeat(32)}`);
    fs.mkdirSync(txDir1, { mode: 0o700 });
    fs.writeFileSync(path.join(txDir1, 'plan.json'), JSON.stringify({
        version: 1,
        markerIndex: 0,
        entries: [{
            op: 'move',
            from: path.relative(tmp, srcA),
            to: path.relative(tmp, dstA),
            id: `${stSrc.dev}/${stSrc.ino}`,
            size: Number(stSrc.size),
            sha256: sha(fs.readFileSync(srcA)),
            caseOnly: false,
        }],
    }));
    recoverCommits(tmp);
    assert.equal(fs.existsSync(srcA), true, 'Uncommitted move must keep source');
    assert.equal(fs.existsSync(dstA), false, 'Uncommitted non-hardlink copy must be rolled back via sha256');
    assert.equal(fs.existsSync(txDir1), false);

    // 4. Simulated crash recovery: committed move forward-finishes secondary file deletion
    const voiceSrc = path.join(tmp, 'depart-voices', 'v1.json');
    const voiceDst = path.join(tmp, 'depart-voices', 'v2.json');
    fs.mkdirSync(path.dirname(voiceSrc), { recursive: true });
    fs.writeFileSync(voiceSrc, '{"version":1}');
    fs.copyFileSync(voiceSrc, voiceDst);
    const stVoice = fs.lstatSync(voiceSrc, { bigint: true });
    const txDir2 = path.join(tmp, `.depart-tx-${'b'.repeat(32)}`);
    fs.mkdirSync(txDir2, { mode: 0o700 });
    fs.writeFileSync(path.join(txDir2, 'plan.json'), JSON.stringify({
        version: 1,
        markerIndex: 0,
        entries: [
            { op: 'move', from: 'chats/Guide/AlreadyUnlinked.jsonl', to: 'chats/Guide/NewChat.jsonl', id: '0/0', size: 1, sha256: 'dead', caseOnly: false },
            { op: 'move', from: path.relative(tmp, voiceSrc), to: path.relative(tmp, voiceDst), id: `${stVoice.dev}/${stVoice.ino}`, size: Number(stVoice.size), sha256: sha(fs.readFileSync(voiceSrc)), caseOnly: false },
        ],
    }));
    recoverCommits(tmp);
    assert.equal(fs.existsSync(voiceSrc), false, 'Committed move recovery must finish unlinking leftover secondary source');
    assert.equal(fs.existsSync(voiceDst), true);
    assert.equal(fs.existsSync(txDir2), false);

    // 5. Keep publish() atomically backfills forkOf.parentIntegrity from sibling parent story
    const keptForkPath = path.join(tmp, 'chats', 'Guide', 'KeptBranch.jsonl');
    const keptJsonl = `${JSON.stringify({ chat_metadata: { integrity: 'kept-uuid-1', depart: { title: 'Kept Branch', forkOf: { chat: 'StoryA', at: 0, keptAt: Date.now() } } } })}\n${JSON.stringify({ is_user: false, mes: 'Branch text' })}\n`;
    publish(tmp, [[keptForkPath, keptJsonl]]);
    const keptHeader = JSON.parse(fs.readFileSync(keptForkPath, 'utf8').split('\n')[0]);
    assert.equal(keptHeader.chat_metadata.depart.forkOf.parentIntegrity, 'par-uuid-1', 'Keep publish() must backfill forkOf.parentIntegrity');

    // 7. moveStory works cleanly via unified commitFiles
    const movedPath = path.join(tmp, 'chats', 'Guide', 'KeptBranchRenamed.jsonl');
    assert.equal(moveStory({ root: tmp }, 'Guide.png', keptForkPath, movedPath), true);
    assert.equal(fs.existsSync(keptForkPath), false);
    assert.equal(fs.existsSync(movedPath), true);
});

test('In-RAM StoryCatalog: zero disk surface, O(1) integrity/book/image indexes, parentIntegrity rename, and strict Try exclusion', async (t) => {
    const { extractImageRefs } = await import('../server/story-catalog.mjs');
    assert.deepEqual(
        [...extractImageRefs('{"url":"/user/images/Guide/depart-1.jpg","md":"![x](/user/images/Guide/pic 2.png)"}')].sort(),
        ['user/images/Guide/depart-1.jpg', 'user/images/Guide/pic 2.png'],
    );

    const { srv, base, postJson: post } = await startTestServer(t, { prefix: 'dep-catalog-', disableRelay: true });

    await post('/api/characters/create', { name: 'Guide' });

    // Save parent story referencing a book + image
    const parentImg = path.join(srv.userDirs.userImages, 'Guide', 'depart-cat-1.jpg');
    fs.mkdirSync(path.dirname(parentImg), { recursive: true });
    fs.writeFileSync(parentImg, Buffer.from('JPG'));

    const saveParent = await post('/api/chats/save', {
        avatar_url: 'Guide.png',
        file_name: 'OriginStory',
        chat: [
            { chat_metadata: { integrity: 'uuid-origin-1', book: 'Chat Book Origin', depart: { title: 'Origin Story', extraBooks: ['SharedAtlas'] } } },
            { is_user: false, mes: 'The lantern gleams.', extra: { media: [{ url: '/user/images/Guide/depart-cat-1.jpg' }] } },
        ],
    });
    assert.equal(saveParent.status, 200);

    // Save child fork WITHOUT forkOf.parentIntegrity -> server auto-backfills from StoryCatalog!
    const saveChild = await post('/api/chats/save', {
        avatar_url: 'Guide.png',
        file_name: 'BranchOne',
        chat: [
            { chat_metadata: { integrity: 'uuid-branch-1', depart: { title: 'Branch One', forkOf: { chat: 'OriginStory', at: 0 } } } },
            { is_user: false, mes: 'A different turn.' },
        ],
    });
    assert.equal(saveChild.status, 200);

    // Save a second child fork with stale forkOf.chat but valid forkOf.parentIntegrity
    const saveUuidChild = await post('/api/chats/save', {
        avatar_url: 'Guide.png',
        file_name: 'BranchUuidOnly',
        chat: [
            { chat_metadata: { integrity: 'uuid-branch-2', depart: { title: 'Branch UUID', forkOf: { chat: 'OldStaleName', parentIntegrity: 'uuid-origin-1', at: 0 } } } },
            { is_user: false, mes: 'Anchored by UUID.' },
        ],
    });
    assert.equal(saveUuidChild.status, 200);

    // Verify GET /api/stories exposes integrity + auto-backfilled parentIntegrity
    const lib = await (await fetch(`${base}/api/stories`)).json();
    const originRow = lib.stories.find(s => s.file === 'OriginStory');
    const childRow = lib.stories.find(s => s.file === 'BranchOne');
    assert.equal(originRow?.integrity, 'uuid-origin-1');
    assert.equal(childRow?.forkOf?.parentIntegrity, 'uuid-origin-1', 'chats/save must auto-backfill forkOf.parentIntegrity');

    // Verify O(1) catalog indexes: integrity, bookRefs, imageRefs, zero extra disk files
    assert.equal(srv.storyCatalog.findByIntegrity(srv.userDirs, 'uuid-origin-1')?.file, 'OriginStory');
    assert.equal(srv.storyCatalog.getBookRefs(srv.userDirs, 'Chat Book Origin').length, 1);
    assert.equal(srv.storyCatalog.getBookRefs(srv.userDirs, 'SharedAtlas').length, 1);
    assert.equal(srv.storyCatalog.stats(srv.userDirs).stories, 3);
    const rootEntries = fs.readdirSync(srv.userDirs.root);
    assert.equal(rootEntries.some(f => /\.db$|\.sqlite|catalog/i.test(f)), false, 'StoryCatalog must have zero disk surface');

    // Image ref protection via O(1) StoryCatalog (including Story Cards book reference)
    const delProtected = await post('/api/images/delete', { path: '/user/images/Guide/depart-cat-1.jpg' });
    assert.equal(delProtected.data.preserved, true);
    assert.equal(fs.existsSync(parentImg), true);

    // Rename parent story -> updates BOTH BranchOne (legacy+backfilled) AND BranchUuidOnly (UUID-only match!)
    const ren = await post('/api/chats/rename', {
        avatar_url: 'Guide.png',
        original_file: 'OriginStory',
        renamed_file: 'OriginRenamed',
    });
    assert.equal(ren.status, 200);
    assert.ok(ren.data.updatedForks?.BranchOne);
    assert.ok(ren.data.updatedForks?.BranchUuidOnly, 'UUID-anchored child must update even when forkOf.chat was stale');
    const uuidChildLoaded = await post('/api/chats/get', { avatar_url: 'Guide.png', file_name: 'BranchUuidOnly' });
    assert.equal(uuidChildLoaded.data[0].chat_metadata.depart.forkOf.chat, 'OriginRenamed');
    assert.equal(uuidChildLoaded.data[0].chat_metadata.depart.forkOf.parentIntegrity, 'uuid-origin-1');

    // Delete parent story -> image ref clears immediately and image can now be deleted
    const delParent = await post('/api/chats/delete', { avatar_url: 'Guide.png', file_name: 'OriginRenamed' });
    assert.equal(delParent.status, 200);
    assert.equal(srv.storyCatalog.findByIntegrity(srv.userDirs, 'uuid-origin-1'), null);
    const delImgNow = await post('/api/images/delete', { path: '/user/images/Guide/depart-cat-1.jpg' });
    assert.equal(delImgNow.data.preserved, undefined);
    assert.equal(fs.existsSync(parentImg), false);

    // Stray Try-marked file on disk is strictly excluded from StoryCatalog
    const strayTry = path.join(srv.userDirs.chats, 'Guide', `Depart Try ${crypto.randomUUID()}.jsonl`);
    fs.writeFileSync(strayTry, `${JSON.stringify({ chat_metadata: { integrity: 'try-never-index', depart: { tryId: 't1', forkOf: { temporary: true } } } })}\n`);
    srv.storyCatalog.indexStoryFromDisk(srv.userDirs, 'Guide.png', strayTry);
    assert.equal(srv.storyCatalog.findByIntegrity(srv.userDirs, 'try-never-index'), null, 'StoryCatalog must never index Try stories');
});

test('Engine Lane Scheduler: explicit lanes, promise-notified notifyIdle (<50ms), consecutive exclusive-job batching, swap handoff, zero-PII kvTelemetry & supportsGrammar reset', async (t) => {
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { ENGINE_LANES } = await import('../server/relay/front-door.mjs');

    let loadedModel = 'koboldcpp/Narrator-A';
    let unloadCalls = 0;
    let restoreCalls = 0;
    let swapLoadCalls = 0;
    let holdCompletion = null;

    const mockServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* empty */ }
            const sendJson = (obj, code = 200) => {
                res.writeHead(code, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            if (req.url === '/api/v1/model') return sendJson({ result: loadedModel });
            if (req.url === '/api/extra/perf') return sendJson({ idle: true, queue: 0, total_gens: 1, quiet: true });
            if (req.url === '/api/admin/reload_config') {
                if (body.filename === 'unload_model') {
                    unloadCalls++;
                    loadedModel = 'koboldcpp/Inactive';
                    return sendJson({ success: true });
                }
                if (body.filename === 'initial_model') {
                    restoreCalls++;
                    loadedModel = 'koboldcpp/Narrator-A';
                    return sendJson({ success: true });
                }
                swapLoadCalls++;
                loadedModel = `koboldcpp/${body.filename}`;
                return sendJson({ success: true });
            }
            if (req.url === '/v1/completions') {
                if (holdCompletion) {
                    const p = holdCompletion;
                    holdCompletion = null;
                    await p;
                }
                return sendJson({
                    choices: [{ text: 'Story output.' }],
                    usage: { prompt_tokens: 100, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 80 } },
                });
            }
            sendJson({ ok: true });
        });
    });
    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    t.after(() => {
        mockServer.closeAllConnections?.();
        return new Promise(r => mockServer.close(r));
    });

    let tryOpen = true;
    const engine = createEngine({
        kcppPort: mockServer.address().port,
        adminPassword: () => 'admin-pw',
        memory: async () => 32,
        protectTries: false,
        tryActive: () => tryOpen,
        log: () => {},
        // Intentionally huge poll (5000ms) to prove waitForIdle uses promise notification, NOT polling!
        timing: { unload: 2000, load: 2000, holdMax: 5000, settle: 5, poll: 5000, scrubAfter: 50 },
    });
    await engine.listen();
    t.after(() => engine.close());

    assert.equal(engine.lane, ENGINE_LANES.IDLE);
    assert.equal(engine.door.lane, ENGINE_LANES.IDLE);
    assert.equal(engine.supportsGrammar, true);

    // 1. Promise-notified waitForIdle wakes immediately when active completion ends (<< 5000ms poll!)
    let releaseTurn;
    holdCompletion = new Promise(r => { releaseTurn = r; });
    const turnPromise = engine.complete({
        body: { prompt: 'CANARY_PRIVATE_PROSE_NEVER_IN_TELEMETRY', max_tokens: 16, stream: false, id_slot: 0, cache_prompt: true },
        ctx: { user: 'u1', avatar: 'Guide.png', chat: 'Harbour' },
        telemetry: { kind: 'story', stablePrefixChars: 24 },
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(engine.lane, ENGINE_LANES.STREAMING);

    // Queue 3 consecutive exclusive jobs while turn is running: J1 runs, J2 is cancelled, J3 batches in SAME unload cycle!
    const events = [];
    let j1Done;
    const j1Finished = new Promise(r => { j1Done = r; });
    let j3Done;
    const j3Finished = new Promise(r => { j3Done = r; });

    const j1 = engine.enqueueExclusive({
        isCancelled: () => false,
        onPhase: (p) => events.push(`j1:${p}`),
        work: async () => {
            assert.equal(engine.lane, ENGINE_LANES.EXCLUSIVE_HOLD);
            events.push('j1:work');
        },
        onError: (e) => events.push(`j1:err:${e.message}`),
        onFinished: () => { events.push('j1:done'); j1Done(); },
    });
    let j2Cancelled = true;
    engine.enqueueExclusive({
        isCancelled: () => j2Cancelled,
        onPhase: () => events.push('j2:phase'),
        work: async () => { events.push('j2:work'); },
        onError: () => events.push('j2:cancelled'),
        onFinished: () => events.push('j2:done'),
    });
    engine.enqueueExclusive({
        isCancelled: () => false,
        onPhase: (p) => events.push(`j3:${p}`),
        work: async () => { events.push('j3:work'); },
        onError: (e) => events.push(`j3:err:${e.message}`),
        onFinished: () => { events.push('j3:done'); j3Done(); },
    });
    assert.ok(j1);

    const tRelease = Date.now();
    releaseTurn();
    const turnRes = await turnPromise;
    await turnRes.text();
    await j1Finished;
    const drainMs = Date.now() - tRelease;
    assert.ok(drainMs < 1500, `notifyIdle must wake waitForIdle immediately without 5000ms polling (took ${drainMs}ms)`);
    await j3Finished;

    assert.equal(unloadCalls, 1, 'Consecutive exclusive batch must unload GGUF strictly ONCE');
    assert.equal(restoreCalls, 1, 'Consecutive exclusive batch must restore GGUF strictly ONCE');
    assert.ok(events.includes('j1:work') && events.includes('j3:work'));
    assert.equal(events.includes('j2:work'), false, 'Cancelled job in batch must not execute work');
    assert.ok(events.indexOf('j1:done') < events.indexOf('j3:work'), 'Completed job in batch finishes before next job starts');
    assert.equal(engine.lane, ENGINE_LANES.IDLE);

    // 2. Exclusive job -> queued swapModel handoff avoids restoring old model in between, and resets supportsGrammar
    engine.setSupportsGrammar(false);
    assert.equal(engine.supportsGrammar, false);
    let paintStart;
    const paintRunning = new Promise(r => { paintStart = r; });
    let allowPaintFinish;
    const paintGate = new Promise(r => { allowPaintFinish = r; });
    engine.enqueueExclusive({
        isCancelled: () => false,
        work: async () => { paintStart(); await paintGate; },
        onFinished: () => {},
    });
    await paintRunning;
    const swapPromise = engine.swapModel('next-model.kcpps');
    allowPaintFinish();
    assert.equal(await swapPromise, true);
    assert.equal(unloadCalls, 2, 'Handoff to swapModel must not perform an extra unload');
    assert.equal(restoreCalls, 1, 'Handoff to swapModel must skip restoring the old model before loading the new one');
    assert.equal(swapLoadCalls, 1);
    assert.equal(engine.supportsGrammar, true, 'Model swap must auto-reset supportsGrammar to true');

    // 3. Zero-PII kvTelemetry ring: records scrubbed non-Try metrics and strictly skips Try traffic
    const teleBeforeTry = engine.getKvTelemetry();
    assert.ok(teleBeforeTry.total >= 1);
    const storyEntry = teleBeforeTry.recent.find(e => e.kind === 'story');
    assert.ok(storyEntry);
    assert.equal(storyEntry.promptTokens, 100);
    assert.equal(storyEntry.cachedTokens, 80);
    assert.equal(storyEntry.genTokens, 12);
    assert.equal(storyEntry.slot, 0);
    assert.equal(storyEntry.cachePrompt, true);
    assert.equal(storyEntry.stablePrefixChars, 24);
    assert.equal(teleBeforeTry.cacheHitRate, 0.8);
    assert.equal(JSON.stringify(teleBeforeTry).includes('CANARY_PRIVATE_PROSE'), false, 'kvTelemetry must contain zero prompt text');

    // Run a private Try completion + forget -> MUST NOT add any entry to kvTelemetry!
    const tryRes = await engine.complete({
        body: { prompt: 'TRY_SECRET_PROMPT_CANARY', max_tokens: 16, stream: false },
        ctx: { user: 'u1', avatar: 'Guide.png', chat: 'Depart Try 1', tryId: 'try-tele-1' },
    });
    await tryRes.text();
    tryOpen = false;
    await engine.forget('Depart Try 1', { user: 'u1', avatar: 'Guide.png', tryId: 'try-tele-1' });
    const teleAfterTry = engine.getKvTelemetry();
    assert.equal(teleAfterTry.total, teleBeforeTry.total, 'Try completions and Try scrubs must NEVER record into kvTelemetry');
    assert.equal(JSON.stringify(teleAfterTry).includes('TRY_SECRET_PROMPT_CANARY'), false);
});

test('Gate-Safe Opaque GET /api/events SSE Bus: 4 opaque events, zero prose/Try leaks, stream cap, keepalive, Gate no-touch & active teardown on lock + idle timeout', async (t) => {
    let fakeNow = Date.now();
    const { srv, port, post } = await startTestServer(t, {
        prefix: 'dep-events-',
        kcppPort: 9,
        protectTries: false,
        events: { maxStreams: 2, maxPerUser: 2, keepaliveMs: 75 },
        gate: {
            enabled: true,
            separateProcess: false,
            port: 0,
            hosts: () => ['depart.events.test'],
            now: () => fakeNow,
            streamCheckMs: 25,
            log: () => {},
        },
    });
    const gatePort = srv.getGate().server.address().port;
    await srv.getGate().adminHandle('user-password', { username: 'admin', password: 'events-secret-pw-123' });

    const openSse = (targetPort, headers = {}) => new Promise((resolve, reject) => {
        const chunks = [];
        let ended = false;
        let onEndResolve;
        const closed = new Promise(r => { onEndResolve = r; });
        const req = http.request({ host: '127.0.0.1', port: targetPort, path: '/api/events', method: 'GET', headers }, (res) => {
            res.setEncoding('utf8');
            res.on('data', d => chunks.push(d));
            const done = () => { if (!ended) { ended = true; onEndResolve(); } };
            res.on('end', done);
            res.on('close', done);
            res.on('error', done);
            resolve({
                status: res.statusCode,
                headers: res.headers,
                text: () => chunks.join(''),
                closed,
                abort: () => { req.destroy(); done(); },
            });
        });
        req.on('error', (err) => {
            if (!ended) { ended = true; onEndResolve(); }
            reject(err);
        });
        req.end();
    });

    // 1. Direct loopback SSE stream receives : connected, : keepalive, and all 4 opaque events (zero prose/Try!)
    const s1 = await openSse(port);
    assert.equal(s1.status, 200);
    assert.match(String(s1.headers['content-type'] || ''), /text\/event-stream/);
    t.after(() => s1.abort());

    // Stream cap enforcement (maxStreams: 2 -> 3rd returns 429 + Retry-After)
    const s2 = await openSse(port);
    assert.equal(s2.status, 200);
    const s3 = await openSse(port);
    assert.equal(s3.status, 429);
    assert.equal(s3.headers['retry-after'], '5');
    s2.abort();
    await new Promise(r => setTimeout(r, 30));

    // Wait for at least one : keepalive frame (75ms interval)
    await new Promise(r => setTimeout(r, 110));
    assert.match(s1.text(), /: connected/);
    assert.match(s1.text(), /: keepalive/);

    // Trigger saved-story, book, settings, and model-changed events + a private Try flow
    const canary = 'SECRET_STORY_CANARY_PROSE_7741';
    await post('/api/characters/create', { name: 'Guide' });
    await post('/api/chats/save', {
        avatar_url: 'Guide.png',
        file_name: 'CanaryTitleSecret',
        chat: [{ chat_metadata: { integrity: 'ev-1', depart: { title: 'CanaryTitleSecret' } } }, { is_user: false, mes: canary }],
    });
    await post('/api/books/edit', { name: 'CanaryBookSecret', data: { entries: { 0: { comment: 'Eva', content: canary } } } });
    await post('/api/settings/save', { theme: 'grimoire', pictureCardsRevision: 'rev-ev-1' });
    srv.eventBus.publish('model-changed', { prose: canary, title: 'LeakTitle' });
    // Rejected non-allowlisted event name
    assert.equal(srv.eventBus.publish('try-saved', {}), false);

    // Wait for events to flush, then snapshot frame count before Try flow
    await new Promise(r => setTimeout(r, 40));
    const afterSavedText = s1.text();
    assert.match(afterSavedText, /event: story-saved/);
    assert.match(afterSavedText, /event: book-saved/);
    assert.match(afterSavedText, /event: settings-saved/);
    assert.match(afterSavedText, /event: model-changed/);
    assert.equal(afterSavedText.includes(canary), false, 'SSE must contain ZERO prose');
    assert.equal(afterSavedText.includes('CanaryTitleSecret'), false, 'SSE must contain ZERO story titles/filenames');
    assert.equal(afterSavedText.includes('CanaryBookSecret'), false, 'SSE must contain ZERO book names');
    assert.equal(afterSavedText.includes('LeakTitle'), false, 'SSE must strip non-allowlisted payload keys');

    // Run full Try create -> save -> book edit -> discard -> MUST emit ZERO SSE events!
    const lenBeforeTry = s1.text().length;
    const tc = await (await post('/api/relay/memory/create', {
        avatar: 'Guide.png', file: 'CanaryTry', book: 'Chat Book CanaryTry', isolated: true, protocol: 5,
    })).json();
    await post('/api/relay/memory/chats/save', {
        avatar_url: 'Guide.png', file_name: 'CanaryTry', tryId: tc.id,
        chat: [{ chat_metadata: { depart: { tryId: tc.id, forkOf: { temporary: true } } } }, { is_user: false, mes: canary }],
    });
    await post('/api/relay/memory/books/edit', {
        avatar_url: 'Guide.png', file: 'CanaryTry', tryId: tc.id,
        name: 'Chat Book CanaryTry', data: { entries: { 0: { comment: 'SecretTryCard' } } },
    });
    await post('/api/relay/delete-fork', {
        avatar: 'Guide.png', file: 'CanaryTry', tryId: tc.id, temporary: true,
    });
    await new Promise(r => setTimeout(r, 40));
    const tryDelta = s1.text().slice(lenBeforeTry);
    assert.equal(/event:\s/.test(tryDelta), false, `Try lifecycle must emit ZERO SSE events (got: ${tryDelta})`);
    s1.abort();
    await new Promise(r => setTimeout(r, 30));

    // 2. Gate invariants: locked -> 401; unlocked -> does NOT touch(session); POST /__gate/lock destroys socket; idle timeout destroys socket
    const gateReq = (method, reqPath, headers = {}, body = null) =>
        rawHttpReq(gatePort, method, reqPath, { host: 'depart.events.test', ...headers }, body);

    // Locked /api/events -> 401 X-Depart-Gate: locked
    const lockedEv = await gateReq('GET', '/api/events', { accept: 'text/event-stream' });
    assert.equal(lockedEv.status, 401);
    assert.equal(lockedEv.headers['x-depart-gate'], 'locked');

    // Sign in via Gate scrypt password form POST to get a real __Host-depart_gate session cookie
    const signInGate = async () => {
        const logged = await gateReq('POST', '/__gate/password/verify', {
            origin: 'https://depart.events.test',
            'content-type': 'application/json',
        }, JSON.stringify({ username: 'admin', password: 'events-secret-pw-123' }));
        assert.equal(logged.status, 200);
        const rawCookie = Array.isArray(logged.headers['set-cookie']) ? logged.headers['set-cookie'][0] : logged.headers['set-cookie'];
        return String(rawCookie || '').split(';')[0];
    };

    const cookie1 = await signInGate();
    const gateStore = srv.getGate().store;
    const sess1 = gateStore.sessions.at(-1);
    const initialLastActive = sess1.lastActive;

    // Advance clock by 60s and open /api/events through Gate -> must NOT call touch(session)!
    fakeNow += 60_000;
    const gateSse1 = await openSse(gatePort, { host: 'depart.events.test', cookie: cookie1, accept: 'text/html, text/event-stream' });
    assert.equal(gateSse1.status, 200);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sess1.lastActive, initialLastActive, 'GET /api/events must NEVER call Gate touch(session)');

    // POST /__gate/lock must actively destroy the open proxied SSE stream immediately
    const lockRes = await gateReq('POST', '/__gate/lock', {
        cookie: cookie1,
        origin: 'https://depart.events.test',
        'content-type': 'application/json',
    }, '{}');
    assert.equal(lockRes.status, 200);
    await Promise.race([
        gateSse1.closed,
        new Promise((_, rej) => setTimeout(() => rej(new Error('POST /__gate/lock did not destroy open /api/events socket')), 1500)),
    ]);

    // Idle timeout must actively destroy the open proxied SSE stream without any client request
    const cookie2 = await signInGate();
    const gateSse2 = await openSse(gatePort, { host: 'depart.events.test', cookie: cookie2 });
    assert.equal(gateSse2.status, 200);
    await new Promise(r => setTimeout(r, 30));
    // Jump clock past account idleMinutes (20 min) -> Gate sweep timer must tear down gateSse2 automatically!
    const adminIdleMinutes = srv.getGate().state.accounts[0].idleMinutes;
    fakeNow += (adminIdleMinutes + 1) * 60_000;
    await Promise.race([
        gateSse2.closed,
        new Promise((_, rej) => setTimeout(() => rej(new Error('Gate idle timeout did not destroy open /api/events socket')), 1500)),
    ]);

    // Subsequent reconnect attempt immediately receives 401 X-Depart-Gate: locked
    const reconnect = await gateReq('GET', '/api/events', { cookie: cookie2 });
    assert.equal(reconnect.status, 401);
    assert.equal(reconnect.headers['x-depart-gate'], 'locked');
});

test('Security hardening: cross-port CSRF, image MIME/symlink confinement, Gate __Host- cookie, session rotation, and WebAuthn RSA/CBOR bounds', async (t) => {
    const { cborDecode, coseToJwk } = await import('../server/gate/webauthn.mjs');
    let fakeNow = Date.now();
    const { srv, base, tmp } = await startTestServer(t, {
        prefix: 'dep-sec-hard-',
        makeOptions: (dir) => ({
            dataRoot: path.join(dir, 'data'),
            modelsDir: path.join(dir, 'models'),
            disableRelay: true,
            gate: {
                enabled: true,
                separateProcess: false,
                port: 0,
                hosts: ['depart.sec.test'],
                statePath: path.join(dir, 'gate-state.json'),
                now: () => fakeNow,
                log: () => {},
            },
        }),
    });
    await srv.getGate().adminHandle('user-password', { username: 'admin', password: 'correct-pass-1234' });
    const gatePort = srv.getGate().server.address().port;

    // 1. Cross-port localhost CSRF blocked (both Origin port mismatch AND Sec-Fetch-Site: same-site)
    const crossPortOrigin = await fetch(`${base}/api/settings/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:3000' },
        body: '{}',
    });
    assert.equal(crossPortOrigin.status, 403, 'cross-port loopback Origin must be rejected');

    const sameSiteHdr = await fetch(`${base}/api/settings/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-site' },
        body: '{}',
    });
    assert.equal(sameSiteHdr.status, 403, 'Sec-Fetch-Site: same-site must be rejected');

    const exactOrigin = await fetch(`${base}/api/settings/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin' },
        body: '{}',
    });
    assert.equal(exactOrigin.status, 200, 'exact same-origin POST must succeed');

    // 2. /user/images/* rejects non-raster files (.svg, .html) AND symlink escapes, sandboxes valid images
    const imgDir = path.join(srv.userDirs.userImages, 'Narrator');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'pic.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    fs.writeFileSync(path.join(imgDir, 'evil.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    fs.writeFileSync(path.join(imgDir, 'evil.html'), '<html><body>nope</body></html>');
    const outsideSecret = path.join(tmp, 'outside-secret.jpg');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET');
    fs.symlinkSync(outsideSecret, path.join(imgDir, 'link.jpg'));

    const goodImg = await fetch(`${base}/user/images/Narrator/pic.jpg`);
    assert.equal(goodImg.status, 200);
    assert.equal(goodImg.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal((await fetch(`${base}/user/images/Narrator/evil.svg`)).status, 404, '.svg must never be served from /user/images/*');
    assert.equal((await fetch(`${base}/user/images/Narrator/evil.html`)).status, 404, '.html must never be served from /user/images/*');
    assert.equal((await fetch(`${base}/user/images/Narrator/link.jpg`)).status, 404, 'symlink escaping userImages must be rejected');

    // Symlink delete must be rejected with 403 and leave outside target intact
    const delLink = await fetch(`${base}/api/images/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'user/images/Narrator/link.jpg' }),
    });
    assert.equal(delLink.status, 403);
    assert.equal(fs.existsSync(outsideSecret), true);

    // 3. Gate: __Host- cookie prefix, strict CSP without unsafe-inline, session rotation on re-auth, exponential backoff
    const gateReq = (method, reqPath, headers = {}, body = null) =>
        rawHttpReq(gatePort, method, reqPath, { host: 'depart.sec.test', ...headers }, body);

    const signIn = async (existingCookie = '') => {
        const logged = await gateReq('POST', '/__gate/password/verify', {
            origin: 'https://depart.sec.test',
            'content-type': 'application/json',
            ...(existingCookie ? { cookie: existingCookie } : {}),
        }, JSON.stringify({ username: 'admin', password: 'correct-pass-1234' }));
        assert.equal(logged.status, 200);
        const setCookie = Array.isArray(logged.headers['set-cookie']) ? logged.headers['set-cookie'][0] : logged.headers['set-cookie'];
        return String(setCookie || '');
    };

    const setCookie1 = await signIn();
    assert.ok(setCookie1.startsWith('__Host-depart_gate='), `Gate cookie must use __Host- prefix (got: ${setCookie1})`);
    const cookie1 = setCookie1.split(';')[0];

    // Step-up re-authentication MUST rotate the session token and invalidate the old token immediately!
    const setCookie2 = await signIn(cookie1);
    const cookie2 = setCookie2.split(';')[0];
    assert.notEqual(cookie2, cookie1, 'Re-authentication must rotate the Gate session token');
    assert.equal((await gateReq('GET', '/api/ping', { cookie: cookie1 })).status, 401, 'Old rotated session token must be invalidated');
    assert.equal((await gateReq('GET', '/api/ping', { cookie: cookie2 })).status, 200, 'New rotated session token must work');

    // Strict CSP on /__gate/password (password 429 lockout & Retry-After verified in multi_account_auth_test.mjs)
    const pwPage = await gateReq('GET', '/__gate/password');
    assert.equal(pwPage.status, 200);
    assert.ok(!String(pwPage.headers['content-security-policy'] || '').includes("script-src 'self' 'unsafe-inline'"));

    // 4. WebAuthn hardening: reject < 2048-bit RSA keys and unsafe 64-bit CBOR lengths
    const weakRsa = new Map([[1, 3], [3, -257], [-1, Buffer.alloc(128, 0xaa)], [-2, Buffer.from([1, 0, 1])]]);
    assert.throws(() => coseToJwk(weakRsa), /2048 bits/, '1024-bit RSA passkey must be rejected');
    const overflowCbor = Buffer.from([0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    assert.throws(() => cborDecode(overflowCbor), /overflow/, 'CBOR uint64 above MAX_SAFE_INTEGER must be rejected');
});

test('Security hardening (Gate & Relay): path normalization, Host checks, Turn Relay text/plain + Try redaction/zeroing, symlink-safe cleanup, and persist path sanitization', async (t) => {
    const sanitize = (await import('sanitize-filename')).default;
    const { isPathUnderParent } = await import('../server/util.mjs');
    const { deletePaintedPictures, deleteForkBackups, tidyStories } = await import('../server/relay/cleanup.mjs');
    const { createMemoryStore, persist } = await import('../server/relay/memory.mjs');
    const { createTurnRelay } = await import('../server/relay/turns.mjs');
    const express = (await import('express')).default;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-sec-gate-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Mock upstream LLM that echoes an HTML + secret canary error body on 500
    const canary = 'PRIVATE_TRY_PROMPT_LEAK_CANARY_9821';
    const mockLlm = http.createServer((req, res) => {
        req.resume();
        if (req.url === '/v1/completions') {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end(`<script>alert(1)</script> bad prompt: ${canary}`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'koboldcpp/Mock-Model' }));
    });
    await new Promise(r => mockLlm.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockLlm.close(() => r())));
    const llmPort = mockLlm.address().port;

    let fakeNow = Date.now();
    const { srv, base } = await startTestServer(t, {
        prefix: 'dep-sec-gate-srv-',
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: llmPort, model: 'mock', protectTries: false },
        gate: {
            enabled: true,
            separateProcess: false,
            port: 0,
            hosts: ['depart.example.test'],
            statePath: path.join(tmp, 'gate-state.json'),
            now: () => fakeNow,
            streamCheckMs: 50,
            log: () => {},
        },
    });
    await srv.getGate().adminHandle('user-password', { username: 'admin', password: 'gate-pass-1234' });
    const gatePort = srv.getGate().server.address().port;
    const gateReq = (method, reqPath, headers = {}, body = null) =>
        rawHttpReq(gatePort, method, reqPath, { host: 'depart.example.test', ...headers }, body);

    const signInGate = async () => {
        const logged = await gateReq('POST', '/__gate/password/verify', {
            origin: 'https://depart.example.test',
            'content-type': 'application/json',
        }, JSON.stringify({ username: 'admin', password: 'gate-pass-1234' }));
        assert.equal(logged.status, 200);
        const setCookie = Array.isArray(logged.headers['set-cookie']) ? logged.headers['set-cookie'][0] : logged.headers['set-cookie'];
        return String(setCookie || '').split(';')[0];
    };

    // 1. Gate: Host userinfo / malformed Host and path-normalization / parser-differential attacks rejected
    assert.equal((await gateReq('GET', '/manifest.json', { host: 'evil@depart.example.test' })).status, 403, 'Host userinfo bypass must be blocked');
    assert.equal((await gateReq('GET', '/manifest.json', { host: 'depart.example.test#frag' })).status, 403, 'Host fragment injection must be blocked');
    assert.equal((await gateReq('GET', '/api/foo/../../manifest.json')).status, 403, 'Dot-segment traversal to PUBLIC_PATHS must be blocked');
    assert.equal((await gateReq('GET', '/api/foo\\..\\manifest.json')).status, 403, 'Backslash path confusion must be blocked');
    assert.equal((await gateReq('GET', '/%2e%2e/manifest.json')).status, 403, 'Encoded dot-segment path must be blocked');
    assert.equal((await gateReq('GET', '/%5f_gate/status')).status, 403, 'Encoded /__gate path must never reach upstream fallback');

    // Trailing-slash and percent-encoded /api/events MUST still be tracked and torn down on POST /__gate/lock!
    const cookie = await signInGate();
    const openGateSse = (reqPath) => new Promise((resolve, reject) => {
        let closedResolve;
        const closed = new Promise(r => { closedResolve = r; });
        const r = http.request({
            host: '127.0.0.1',
            port: gatePort,
            method: 'GET',
            path: reqPath,
            headers: { host: 'depart.example.test', cookie, accept: 'text/event-stream' },
        }, (res) => {
            res.on('data', () => {});
            res.once('close', () => closedResolve());
            res.once('end', () => closedResolve());
            resolve({ status: res.statusCode, closed });
        });
        r.on('error', () => closedResolve());
        r.end();
    });
    const sseSlash = await openGateSse('/api/events/');
    const sseUpper = await openGateSse('/API/EVENTS');
    assert.equal(sseSlash.status, 200);
    assert.equal(sseUpper.status, 200);
    const lockRes = await gateReq('POST', '/__gate/lock', {
        cookie,
        origin: 'https://depart.example.test',
        'content-type': 'application/json',
    }, '{}');
    assert.equal(lockRes.status, 200);
    await Promise.race([
        Promise.all([sseSlash.closed, sseUpper.closed]),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Case/trailing-slash /api/events stream survived POST /__gate/lock')), 1500)),
    ]);

    // Uppercase /API/RELAY/MEMORY/* picture path through Gate must still enforce Cache-Control: no-store and strip ETag
    const cookie2 = await signInGate();
    const imgDir = path.join(srv.userDirs.userImages, 'Narrator');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'depart-test-1.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const normalPic = await gateReq('GET', '/user/images/Narrator/depart-test-1.jpg', { cookie: cookie2 });
    assert.equal(normalPic.status, 200);
    assert.equal(normalPic.headers['cache-control'], 'no-store');
    assert.equal(normalPic.headers.etag, undefined);
    const gateTry = srv.getRelay().memory.create('default-user', { avatar: 'Guide.png', file: 'GatePicTry', isolated: true });
    srv.getRelay().memory.putPicture('default-user', gateTry, 'depart-try-1.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const upperTryPic = await gateReq('GET', `/API/RELAY/MEMORY/${gateTry.id}/depart-try-1.jpg`, { cookie: cookie2 });
    assert.equal(upperTryPic.status, 200);
    assert.equal(upperTryPic.headers['cache-control'], 'no-store');
    assert.equal(upperTryPic.headers.etag, undefined);
    srv.getRelay().memory.drop('default-user', 'GatePicTry', 'Guide.png');

    // 2. Turn Relay: plain-text Content-Type on error AND scrubbed error body on Private Try
    const health = await (await fetch(`${base}/api/relay/health`)).json();
    const normalErrRes = await fetch(`${base}/api/relay/start?id=normerr1&avatar=Guide.png&chat=Story1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'openai-compat', stream: true, prompt: 'hello' }),
    });
    assert.equal(normalErrRes.status, 500);
    assert.match(String(normalErrRes.headers.get('content-type') || ''), /^text\/plain\b/, 'Turn relay errors must be text/plain, never text/html');

    const tryCreated = await (await fetch(`${base}/api/relay/memory/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'TryErrScrub', isolated: true, protocol: health.version }),
    })).json();
    const tryErrRes = await fetch(`${base}/api/relay/start?id=tryerr1&avatar=Guide.png&chat=TryErrScrub`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'openai-compat', stream: true, prompt: canary, depart_try_id: tryCreated.id }),
    });
    assert.equal(tryErrRes.status, 500);
    assert.match(String(tryErrRes.headers.get('content-type') || ''), /^text\/plain\b/);
    const tryErrText = await tryErrRes.text();
    assert.equal(tryErrText.includes(canary), false, 'Private Try /start error must scrub upstream body');
    assert.equal(tryErrText.includes('<script>'), false);
    const tryStatus = await (await fetch(`${base}/api/relay/status?id=tryerr1`)).json();
    assert.equal(String(tryStatus.error || '').includes(canary), false, 'Private Try /status must scrub upstream error body');
    const tryStreamErr = await fetch(`${base}/api/relay/stream?id=tryerr1`);
    assert.match(String(tryStreamErr.headers.get('content-type') || ''), /^text\/plain\b/);
    assert.equal((await tryStreamErr.text()).includes(canary), false, 'Private Try /stream must scrub upstream error body');
    await fetch(`${base}/api/relay/delete-fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'TryErrScrub', tryId: tryCreated.id, temporary: true }),
    });

    // Turn Relay buffer zeroing on dropFor
    const chunkRef = Buffer.from('data: {"choices":[{"text":"SECRET_TRY_PROSE"}]}\n\n');
    const fakeStream = new (await import('node:events')).EventEmitter();
    const fakeTurnRelay = createTurnRelay({
        engine: {
            complete: async () => {
                setImmediate(() => {
                    fakeStream.emit('data', chunkRef);
                    fakeStream.emit('end');
                });
                return { ok: true, status: 200, body: fakeStream };
            },
            abort: async () => ({ ok: true, status: 200 }),
        },
        userKey: () => 'u1',
        memory: null,
    });
    const miniApp = express();
    miniApp.use(express.json());
    const miniRouter = express.Router();
    fakeTurnRelay.registerRoutes(miniRouter);
    miniApp.use(miniRouter);
    const miniSrv = await new Promise(r => { const s = miniApp.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => new Promise(r => miniSrv.close(() => r())));
    const miniPort = miniSrv.address().port;
    const streamResp = await fetch(`http://127.0.0.1:${miniPort}/start?id=zerochk1&avatar=Guide.png&chat=ZeroStory`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'hi' }),
    });
    await streamResp.text();
    fakeTurnRelay.dropFor('ZeroStory', 'Guide.png', 'u1');
    assert.equal(chunkRef.every(b => b === 0), true, 'dropFor must zero prose Buffer chunks in RAM');

    // 3. Symlink-safe cleanup (deletePaintedPictures, deleteForkBackups, tidyStories) & World Rules pack endpoints
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsidePic = path.join(outsideDir, 'depart-outside-1.jpg');
    fs.writeFileSync(outsidePic, 'DO_NOT_DELETE_PIC');
    const oldTime = new Date(Date.now() - 48 * 3600000);
    fs.utimesSync(outsidePic, oldTime, oldTime);
    fs.symlinkSync(outsidePic, path.join(imgDir, 'depart-outside-1.jpg'));
    fs.symlinkSync(outsideDir, path.join(srv.userDirs.userImages, 'SymOutside'));

    const memStore = createMemoryStore();
    const picDeleted = await deletePaintedPictures(srv.userDirs, new Set([
        'user/images/Narrator/depart-outside-1.jpg',
        'user/images/SymOutside/depart-outside-1.jpg',
    ]), { memory: memStore, isPathUnderParent });
    assert.equal(picDeleted, 0, 'deletePaintedPictures must never unlink symlinks or files via symlinked dirs');
    assert.equal(fs.existsSync(outsidePic), true);

    fs.mkdirSync(srv.userDirs.backups, { recursive: true });
    const outsideBackup = path.join(outsideDir, 'chat_ext_1.jsonl');
    fs.writeFileSync(outsideBackup, JSON.stringify({ chat_metadata: { integrity: 'int-sym-1', depart: { forkOf: { chat: 'orig' } } } }) + '\n');
    fs.symlinkSync(outsideBackup, path.join(srv.userDirs.backups, 'chat_ext_1.jsonl'));
    assert.equal(await deleteForkBackups(srv.userDirs.backups, 'int-sym-1'), 0, 'deleteForkBackups must never unlink symlinked backups');
    assert.equal(fs.existsSync(outsideBackup), true);

    const tidyState = {};
    const nowT = Date.now();
    await tidyStories(srv.userDirs, tidyState, { memory: memStore, sanitize, isPathUnderParent, now: nowT, newGraceMs: 0, goneGraceMs: 0 });
    await tidyStories(srv.userDirs, tidyState, { memory: memStore, sanitize, isPathUnderParent, now: nowT + 60000, newGraceMs: 0, goneGraceMs: 0 });
    assert.equal(fs.existsSync(outsidePic), true, 'tidyStories must never delete external symlink targets (pictures)');
    assert.equal(fs.existsSync(outsideBackup), true, 'tidyStories must never delete external symlink targets (backups)');

    const packsDir = path.join(srv.userDirs.root, 'depart-world-rules');
    fs.mkdirSync(packsDir, { recursive: true });
    const outsidePack = path.join(outsideDir, 'secret-pack.json');
    fs.writeFileSync(outsidePack, JSON.stringify({ id: 'sym-pack', name: 'Secret Pack', enabled: true }));
    fs.symlinkSync(outsidePack, path.join(packsDir, 'sym-pack.json'));
    const wrSources = await (await fetch(`${base}/api/depart/world-rules/sources`)).json();
    assert.equal(wrSources.packs.some(p => p.id === 'sym-pack'), false, 'World Rules sources must skip symlinked packs');
    const wrImport = await fetch(`${base}/api/depart/world-rules/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packId: 'sym-pack' }),
    });
    assert.equal(wrImport.status, 403, 'World Rules import must reject symlinked pack');
    const wrDelete = await fetch(`${base}/api/depart/world-rules/packs/sym-pack`, { method: 'DELETE' });
    assert.equal(wrDelete.status, 403, 'World Rules delete must reject symlinked pack');
    assert.equal(fs.existsSync(outsidePack), true);

    // 4. memory.mjs persist() sanitizes avatar and character folder names consistently with resolveChatPath()
    const persistStory = memStore.create('u1', { avatar: 'nested/dir.png', file: 'KeepSafe', character: 'char/sub', isolated: true });
    const picBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const picUrl = memStore.putPicture('u1', persistStory, 'depart-keep-1.jpg', picBytes);
    memStore.saveChat('u1', persistStory, [
        { chat_metadata: { depart: { tryId: persistStory.id, forkOf: { chat: 'orig', temporary: true } } } },
        { is_user: false, mes: 'A lantern glows.', extra: { media: [{ url: picUrl }] } },
    ]);
    fs.mkdirSync(srv.userDirs.chats, { recursive: true });
    fs.mkdirSync(srv.userDirs.worlds, { recursive: true });
    persist(persistStory, {
        chatsDir: srv.userDirs.chats,
        worldsDir: srv.userDirs.worlds,
        imagesDir: srv.userDirs.userImages,
        userRoot: srv.userDirs.root,
        sanitize,
        isPathUnderParent,
        title: 'Kept Story',
    });
    assert.equal(fs.existsSync(path.join(srv.userDirs.chats, 'nested', 'dir', 'KeepSafe.jsonl')), false, 'persist must not create nested unsanitized avatar folders');
    assert.equal(fs.existsSync(path.join(srv.userDirs.chats, 'nesteddir', 'KeepSafe.jsonl')), true, 'persist must sanitize avatar folder identically to charFolder()');
    assert.equal(fs.existsSync(path.join(srv.userDirs.userImages, 'charsub', 'depart-keep-1.jpg')), true, 'persist must sanitize character image folder');
});

test('Security hardening (Credentials, ReDoS & Gate): painter creds, structural ReDoS, backup symlink safety, Try error redaction, symlink reads, Gate challenge rate limit & SW CSP', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-sec-creds-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Structural ReDoS guard (JS + Python parity)
    const { compileSafeUserRegex } = await import('../shared/lib/text.js');
    const badRegexes = [
        '(a+)+', '((a+))+', '((a*b)+)+', '(a|aa)+', '((a|b))+', '(a+){2,}', '((a){3}){3}', '(a)\\1',
        '(a?)+', 'a?'.repeat(15), '(a?)'.repeat(15), '(?:\\s+(?:and|or|the))*',
    ];
    for (const pat of badRegexes) {
        assert.equal(compileSafeUserRegex(pat, 'i'), null, `JS compileSafeUserRegex must reject ${pat}`);
    }
    assert.equal(compileSafeUserRegex('a'.repeat(500), 'i', 400), null, 'overlong user regex must be rejected');
    const longAlternation = '\\b(?:' + Array.from({ length: 30 }, (_, i) => `creature${i}s?`).join('|') + ')\\b';
    const goodRegexes = [
        ['\\b(?:man|woman|boy|girl)s?\\b', 400],
        ['\\bin an? ((?:(?:dirty|stained|old|tattered),?\\s+){0,4})work-?smock\\b(?!\\s+(?:tunic|worn|as\\b|that\\b))', 800],
        [longAlternation, 2400],
        ['\\b(ears?)\\b[^,.;]{0,60}?\\b(?:perked?|droop(?:s|ed|ing)?)\\b(?:\\s+(?:and|flat|down|against|the|sides?|of|his|head)){0,8}', 1000],
    ];
    for (const [pat, maxLen] of goodRegexes) {
        assert.ok(compileSafeUserRegex(pat, 'i', maxLen) instanceof RegExp, `JS compileSafeUserRegex must allow ${pat}`);
    }

    // 2. HTTP painter on a separate port MUST NOT receive KoboldCpp's bearer secret, and Try painter errors MUST be scrubbed
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, '.kcpp-password'), 'KCPP_SECRET_DO_NOT_LEAK_TO_PAINTER', { mode: 0o600 });
    fs.writeFileSync(path.join(modelsDir, '.kcpp-admin-password'), 'KCPP_ADMIN_DO_NOT_LEAK', { mode: 0o600 });
    const painterAuthSeen = [];
    const mockSdServer = http.createServer((req, res) => {
        if (req.headers.authorization) painterAuthSeen.push(req.headers.authorization);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: '/var/private-host/model.safetensors failed' }));
    });
    await new Promise(r => mockSdServer.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockSdServer.close(() => r())));
    const sdPort = mockSdServer.address().port;

    const { srv, port: bound, base } = await startTestServer(t, {
        prefix: 'depart-sec-creds-srv-',
        dataRoot: path.join(tmp, 'data'),
        modelsDir,
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59994 },
        painter: { provider: 'sd-webui', endpoint: `http://127.0.0.1:${sdPort}`, unloadLlm: false },
    });

    await fetch(`${base}/api/relay/image-models`);
    assert.deepEqual(painterAuthSeen, [], 'Separate HTTP painter port must NEVER receive KoboldCpp .kcpp-password');

    // Private Try paint error scrubbing (no raw host paths or internal details)
    const { createPainter } = await import('../server/relay/painter.mjs');
    const tryPainter = createPainter({
        engine: { busy: false },
        provider: 'sd-webui',
        endpoint: `http://127.0.0.1:${sdPort}`,
        unloadLlm: false,
        log: () => {},
    });
    const jobId = tryPainter.start({
        user: 'u1', avatar: 'Narrator.png', chat: 'TryChat', tryId: 'try-secret-1',
        items: [{ id: 'p1', prompt: 'A quiet lantern' }],
        save: () => '/memory/p1.jpg',
    });
    for (let i = 0; i < 40 && !tryPainter.status(jobId, 'u1')?.endedAt; i++) {
        await new Promise(r => setTimeout(r, 25));
    }
    const jobStatus = tryPainter.status(jobId, 'u1');
    assert.equal(jobStatus.phase, 'failed');
    assert.equal(jobStatus.error, 'Painting failed.', 'Try painter job error must be scrubbed');
    assert.equal(jobStatus.failed[0].message, 'Painting failed.', 'Try painter per-item error must be scrubbed');

    // 3. Symlink checks on read paths (chats, books, characters, createKcppAuth)
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const secretChat = path.join(outsideDir, 'secret.jsonl');
    const secretBook = path.join(outsideDir, 'secret-book.json');
    const secretKey = path.join(outsideDir, 'secret-key.txt');
    fs.writeFileSync(secretChat, '{"chat_metadata":{}}\n{"mes":"OUTSIDE_CHAT_SECRET"}\n');
    fs.writeFileSync(secretBook, '{"entries":{"0":{"content":"OUTSIDE_BOOK_SECRET"}}}');
    fs.writeFileSync(secretKey, 'OUTSIDE_KEY_SECRET');

    const narrDir = path.join(srv.userDirs.chats, 'Narrator');
    fs.mkdirSync(narrDir, { recursive: true });
    fs.mkdirSync(srv.userDirs.worlds, { recursive: true });
    fs.symlinkSync(secretChat, path.join(narrDir, 'SymStory.jsonl'));
    fs.symlinkSync(secretBook, path.join(srv.userDirs.worlds, 'SymBook.json'));

    const symChatRes = await fetch(`${base}/api/chats/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Narrator.png', file: 'SymStory' }),
    });
    assert.equal(symChatRes.status, 400, '/api/chats/get must reject symlinked story JSONL');

    const symBookRes = await fetch(`${base}/api/books/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'SymBook' }),
    });
    assert.equal(symBookRes.status, 400, '/api/books/get must reject symlinked Story Cards book');

    const symSearch = await (await fetch(`${base}/api/stories/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Narrator.png', query: 'outside_chat_secret' }),
    })).json();
    assert.deepEqual(symSearch, [], '/api/stories/search must skip symlinked JSONL files');

    const { createKcppAuth } = await import('../server/util.mjs');
    const symKeyLink = path.join(tmp, 'sym-kcpp-password');
    fs.symlinkSync(secretKey, symKeyLink);
    assert.equal(createKcppAuth({ passwordFile: symKeyLink, backend: 'koboldcpp' }).resolveKey(), '', 'createKcppAuth must reject symlinked passwordFile');
    assert.equal(createKcppAuth({ passwordFile: path.join(modelsDir, '.kcpp-password'), backend: 'openai-compat' }).resolveKey(), '', 'createKcppAuth must not read .kcpp-password for openai-compat');

    // 4. Backup restore symlink safety (both symlinked destDir and fallback per-file symlinked subdir)
    const { createEncryptedBackup, restoreEncryptedBackup } = await import('../server/backup.mjs');
    const bkSrc = path.join(tmp, 'bk-src');
    fs.mkdirSync(path.join(bkSrc, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(bkSrc, 'nested', 'story.txt'), 'safe backup content');
    const archivePath = path.join(tmp, 'test.depart-backup');
    createEncryptedBackup({ dataDir: bkSrc, outFile: archivePath, passphrase: 'strong-passphrase-123' });

    const symDest = path.join(tmp, 'sym-dest');
    fs.symlinkSync(outsideDir, symDest);
    assert.throws(
        () => restoreEncryptedBackup({ archivePath, destDir: symDest, passphrase: 'strong-passphrase-123', force: true }),
        /symlink/i,
        'restoreEncryptedBackup must refuse symlinked destination directory',
    );

    if (process.platform !== 'win32') {
        // Make parent read-only so restoreEncryptedBackup stages inside destDir and runs the per-file fallback path!
        const roParent = path.join(tmp, 'ro-parent');
        const fallbackDest = path.join(roParent, 'dest');
        fs.mkdirSync(fallbackDest, { recursive: true });
        fs.symlinkSync(outsideDir, path.join(fallbackDest, 'nested'));
        fs.chmodSync(roParent, 0o500);
        t.after(() => { try { fs.chmodSync(roParent, 0o700); } catch { /* ignore */ } });
        assert.throws(
            () => restoreEncryptedBackup({ archivePath, destDir: fallbackDest, passphrase: 'strong-passphrase-123', force: true }),
            /symlink|non-directory/i,
            'restoreEncryptedBackup fallback path must refuse writing through a planted symlinked subdirectory',
        );
        assert.equal(fs.existsSync(path.join(outsideDir, 'story.txt')), false, 'symlink escape target must remain untouched');
        fs.chmodSync(roParent, 0o700);
    }

    // 5. Gate /__gate/auth/options rate limit + SW offline 503 security headers & SHA-256 CSP hash
    const { createHash } = await import('node:crypto');
    const { injectGateThemes } = await import('../server/gate/themes.mjs');
    const swRaw = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/gate/sw.js'), 'utf8');
    const swRendered = injectGateThemes(swRaw);
    const hashMatch = /const OFFLINE_SCRIPT_HASH = "(sha256-[A-Za-z0-9+/=]+)";/.exec(swRendered);
    assert.ok(hashMatch, 'injectGateThemes must compute and inject SHA-256 hash for sw.js offline script');
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(swRendered);
    assert.ok(scriptMatch);
    const expectedHash = `sha256-${createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64')}`;
    assert.equal(hashMatch[1], expectedHash, 'SW offline CSP script-src hash must match the exact rendered <script> body');

    const gateStatePath = path.join(tmp, 'gate-rate.json');
    fs.writeFileSync(gateStatePath, JSON.stringify({
        version: 1,
        credentials: [{ id: 'cred-1', publicKey: 'ZmFrZQ', alg: -7, counter: 0, transports: ['internal'] }],
        sessions: [],
        idleMinutes: 30,
    }), { mode: 0o600 });
    const { createGate } = await import('../server/gate/index.mjs');
    const gate = createGate({
        port: 0,
        upstreamPort: bound,
        hosts: () => ['gate-rate.example.ts.net'],
        statePath: gateStatePath,
        proxySecret: 'test-gate-rate-proxy-secret-0123456789',
        credentials: () => ({ enabled: false, user: '', pass: '' }),
        log: () => {},
    });
    await gate.listen();
    t.after(() => gate.close());
    const gPort = gate.server.address().port;
    const reqGateAuthOpt = () => new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port: gPort,
            method: 'POST',
            path: '/__gate/auth/options',
            headers: {
                Host: 'gate-rate.example.ts.net',
                Origin: 'https://gate-rate.example.ts.net',
                'Sec-Fetch-Site': 'same-origin',
                'Content-Type': 'application/json',
                'Content-Length': '2',
            },
        }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end('{}');
    });
    let hit429 = false;
    for (let i = 0; i < 32; i++) {
        const st = await reqGateAuthOpt();
        if (st === 429) { hit429 = true; break; }
        assert.equal(st, 200);
    }
    assert.equal(hit429, true, 'POST /__gate/auth/options must rate-limit repeated unauthenticated issuance');
});

test('Security hardening (Try & Symlinks): fail-closed X-Depart-Try header, symlink guards, IPv6 Host guard, Try image sandbox CSP & PNG import hygiene', async (t) => {
    const { srv, base, tmp, rawReq } = await startTestServer(t, {
        prefix: 'depart-sec-try-',
        makeOptions: (dir) => ({
            dataRoot: path.join(dir, 'data'),
            modelsDir: path.join(dir, 'models'),
            kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59993, protectTries: false },
            painter: { provider: 'sd-webui', endpoint: 'http://127.0.0.1:59992', unloadLlm: false },
        }),
    });

    // 1. Fail-closed X-Depart-Try: 1 without tryId on prompt/pre-read/helper routes
    for (const ep of ['/api/depart/build-prompt', '/api/depart/pre-read', '/api/depart/helper']) {
        const r = await fetch(`${base}${ep}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' },
            body: JSON.stringify({ avatar: 'Narrator.png', file: 'Story', prompt: 'hello' }),
        });
        assert.equal(r.status, 409, `${ep} must fail closed (409) when X-Depart-Try: 1 omits tryId`);
    }

    // 2. Remaining symlink gaps (StoryCatalog, settings.json, bookFile/memory, paint dir)
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideStory = path.join(outsideDir, 'leak.jsonl');
    fs.writeFileSync(outsideStory, '{"chat_metadata":{"integrity":"int-leak","depart":{"title":"Leaked"}}}\n{"mes":"OUTSIDE_CATALOG_PREVIEW_SECRET"}\n');
    const outsideBook = path.join(outsideDir, 'leak-book.json');
    fs.writeFileSync(outsideBook, '{"entries":{"0":{"comment":"Leak","content":"OUTSIDE_BOOK_CONTENT"}}}');
    const outsideSettings = path.join(outsideDir, 'leak-settings.json');
    fs.writeFileSync(outsideSettings, '{"secret":"OUTSIDE_SETTINGS"}');

    const { writePngCard } = await import('../server/util.mjs');
    fs.mkdirSync(srv.userDirs.characters, { recursive: true });
    fs.writeFileSync(path.join(srv.userDirs.characters, 'Narrator.png'), writePngCard({ name: 'Narrator' }));
    const narrDir = path.join(srv.userDirs.chats, 'Narrator');
    fs.mkdirSync(narrDir, { recursive: true });
    fs.mkdirSync(srv.userDirs.worlds, { recursive: true });
    fs.mkdirSync(srv.userDirs.userImages, { recursive: true });
    fs.symlinkSync(outsideStory, path.join(narrDir, 'SymCatalog.jsonl'));
    fs.symlinkSync(outsideBook, path.join(srv.userDirs.worlds, 'SymSharedBook.json'));
    fs.symlinkSync(outsideSettings, path.join(srv.userDirs.root, 'settings.json'));
    fs.symlinkSync(outsideDir, path.join(srv.userDirs.userImages, 'SymCharDir'));

    // StoryCatalog must NOT index symlinked stories into GET /api/stories
    const lib = await (await fetch(`${base}/api/stories`)).json();
    assert.equal(lib.stories.some(s => s.file === 'SymCatalog' || String(s.preview || '').includes('OUTSIDE_CATALOG_PREVIEW_SECRET')), false, 'GET /api/stories must never index symlinked JSONL files');

    // Settings routes must reject symlinked settings.json
    const setGet = await fetch(`${base}/api/settings/get`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(setGet.status, 400, '/api/settings/get must reject symlinked settings.json');
    const setSave = await fetch(`${base}/api/settings/save`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"theme":"dark"}' });
    assert.equal(setSave.status, 400, '/api/settings/save must reject symlinked settings.json');

    // card-share bookFile() / /api/relay/memory/books/get must reject symlinked shared books
    const { bookFile } = await import('../server/relay/card-share.mjs');
    assert.throws(() => bookFile(srv.userDirs, 'SymSharedBook'), /Invalid book path/, 'card-share bookFile must reject symlinked books');

    // /api/relay/paint must reject symlinked character image folder before painting/writing
    const realStory = path.join(narrDir, 'RealStory.jsonl');
    fs.writeFileSync(realStory, '{"chat_metadata":{"integrity":"int-real"}}\n{"mes":"A quiet hall."}\n');
    const paintSymRes = await fetch(`${base}/api/relay/paint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar: 'Narrator.png',
            chat: 'RealStory',
            character: 'SymCharDir',
            items: [{ id: 'p1', prompt: 'A quiet hall' }],
        }),
    });
    assert.equal(paintSymRes.status, 400, '/api/relay/paint must reject symlinked user/images/<character> dir');

    // 3. Express IPv6 Host header strictness (reject trailing @evil.com or garbage after ']')
    for (const badHost of ['[::1]@evil.com', '[::1]garbage', '127.0.0.1@evil.com']) {
        const { status } = await rawReq('GET', '/api/ping', { Host: badHost });
        assert.equal(status, 403, `Express must reject malformed Host header: ${badHost}`);
    }

    // 4. Try RAM picture endpoint sets sandboxed media CSP
    const relay = srv.getRelay();
    const tryStory = relay.memory.create('default-user', { avatar: 'Narrator.png', file: 'CspTry', isolated: true });
    const memUrl = relay.memory.putPicture('default-user', tryStory, 'p1.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const memPicRes = await fetch(`${base}/${memUrl}`);
    assert.equal(memPicRes.status, 200);
    assert.equal(memPicRes.headers.get('content-security-policy'), "default-src 'none'; sandbox", 'Try picture route must serve sandboxed media CSP');
    relay.memory.drop('default-user', 'CspTry', 'Narrator.png');

    // 5. Character PNG import blocks Try markers and strips trailing polyglot data after IEND
    const tryCardPng = writePngCard({ name: 'TryCard', description: 'Ref /api/relay/memory/abc/p1.jpg' });
    const impTryCard = await fetch(`${base}/api/import/character`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pngBase64: tryCardPng.toString('base64') }),
    });
    assert.equal(impTryCard.status, 409, '/api/import/character must reject cards containing Try memory markers');

    const cleanCardPng = writePngCard({ name: 'PolyglotCheck', description: 'Clean narrator' });
    const polyglotTail = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');
    const polyglotPng = Buffer.concat([cleanCardPng, polyglotTail]);
    const impClean = await fetch(`${base}/api/import/character`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pngBase64: polyglotPng.toString('base64') }),
    });
    assert.equal(impClean.status, 200);
    const savedCharBytes = fs.readFileSync(path.join(srv.userDirs.characters, 'PolyglotCheck.png'));
    assert.equal(savedCharBytes.includes(polyglotTail), false, '/api/import/character must strip trailing polyglot bytes after IEND');
});

test('Depart Gate host pairing & hostname-change recovery: rpId tracking, single-use code, burn limit, owner enforcement, CLI', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-gate-pair-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const stateDir = path.join(tmp, '_depart-gate');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(stateDir, 'state.json');

    const { createGate } = await import('../server/gate/index.mjs');
    const { createPairingCode, pairFilePath, listActivePairingCodes, verifyAndConsumePairingCode } = await import('../server/gate/pairing.mjs');
    const hasActivePairingCode = (opts) => Object.keys(listActivePairingCodes(opts)).length > 0;

    // Seed a Gate locked to an owner with a single passkey bound to an OLD Tailscale hostname and passwordLogin: false
    const ownerLogin = 'owner@example.test';
    const ownerHash = crypto.createHash('sha256').update(ownerLogin).digest('hex');
    fs.writeFileSync(statePath, JSON.stringify({
        version: 1,
        userId: 'pair-user-1',
        idleMinutes: 20,
        owner: ownerHash,
        credentials: [{
            id: 'old-host-cred',
            alg: -7,
            jwk: { kty: 'EC', crv: 'P-256', x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', y: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
            signCount: 0,
            transports: ['internal'],
            created: 1000,
            lastUsed: 2000,
            label: 'iPhone',
            rpId: 'old-host.example.ts.net',
        }],
        sessions: [],
        passwordLogin: false,
    }, null, 2), { mode: 0o600 });

    let clock = 1_700_000_000_000;
    const gate = createGate({
        port: 0,
        upstreamPort: 9,
        hosts: () => ['new-host.example.ts.net'],
        statePath,
        proxySecret: 'test-gate-pair-proxy-secret-0123456789',
        credentials: () => ({ enabled: false, user: '', pass: '' }),
        now: () => clock,
        log: () => {},
    });
    const gatePort = await gate.listen();
    t.after(async () => gate.close());

    const gateReq = (method, reqPath, headers = {}, body = null) => new Promise((resolve, reject) => {
        const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
        const r = http.request({
            host: '127.0.0.1',
            port: gatePort,
            method,
            path: reqPath,
            headers: {
                host: 'new-host.example.ts.net',
                ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
                ...headers,
            },
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* non-json */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        r.on('error', reject);
        if (payload !== null) r.write(payload);
        r.end();
    });

    // 1. Minimal pre-auth /__gate/status omits account/passkey counts; POST /__gate/auth/options returns 409 pair-needed + wrongHost
    const st = await gateReq('GET', '/__gate/status', { 'tailscale-user-login': ownerLogin });
    assert.equal(st.status, 200);
    assert.equal(st.json.gate, true);
    assert.equal(st.json.locked, true);
    assert.equal(st.json.wrongHostPasskeys, undefined, 'Pre-auth /__gate/status must not leak passkey counts');

    const authOpt = await gateReq('POST', '/__gate/auth/options', {
        'tailscale-user-login': ownerLogin,
        origin: 'https://new-host.example.ts.net',
    }, {});
    assert.equal(authOpt.status, 409);
    assert.equal(authOpt.json.code, 'pair-needed');
    assert.equal(authOpt.json.wrongHost, true);

    // 2. Host issues pairing code: plaintext code must NEVER appear on disk
    const adminAccountId = gate.state.accounts[0].id;
    const issued = createPairingCode({ statePath, accountId: adminAccountId, now: () => clock });
    assert.match(issued.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){3}$/);
    const diskText = fs.readFileSync(pairFilePath(statePath), 'utf8');
    assert.equal(diskText.includes(issued.code), false, 'Plaintext pairing code must never be written to disk');
    assert.equal(diskText.includes(issued.code.replace(/-/g, '')), false, 'Normalized plaintext code must never be written to disk');
    assert.equal(hasActivePairingCode({ statePath, now: () => clock }), true);
    fs.unlinkSync(pairFilePath(statePath));

    // 3. Expired pairing code is rejected and deleted
    const exp = createPairingCode({ statePath, ttlMs: 60_000, now: () => clock });
    clock += 61_000;
    const expRes = verifyAndConsumePairingCode({ statePath, code: exp.code, now: () => clock });
    assert.equal(expRes.ok, false);
    assert.equal(expRes.reason, 'expired');
    assert.equal(fs.existsSync(pairFilePath(statePath)), false);

    // 7. Symlinked pair.json is refused and never followed
    const decoy = path.join(tmp, 'decoy.json');
    fs.writeFileSync(decoy, JSON.stringify({ version: 1, hash: '0'.repeat(64), createdAt: clock, expiresAt: clock + 60_000, attempts: 0, maxAttempts: 5 }));
    fs.symlinkSync(decoy, pairFilePath(statePath));
    const symRes = verifyAndConsumePairingCode({ statePath, code: 'BBBB-BBBB-BBBB-BBBB', now: () => clock });
    assert.equal(symRes.ok, false);
    assert.equal(symRes.reason, 'invalid_file');
    fs.unlinkSync(pairFilePath(statePath));

    // 8. Happy path: issue fresh code, redeem via /__gate/pair/verify (case/space tolerant), single-use, grants fresh session for /__gate/register/options
    const good = createPairingCode({ statePath, accountId: adminAccountId, now: () => clock });
    const pairPage = await gateReq('GET', '/__gate/pair', { 'tailscale-user-login': ownerLogin, accept: 'text/html' });
    assert.equal(pairPage.status, 200);
    assert.ok(pairPage.text.includes('"view":"pair"'));

    const redeemed = await gateReq('POST', '/__gate/pair/verify', {
        'tailscale-user-login': ownerLogin,
        origin: 'https://new-host.example.ts.net',
    }, { code: good.code.toLowerCase().replace(/-/g, ' ') });
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.json.ok, true);
    assert.equal(redeemed.json.next, '/__gate/setup');
    assert.equal(redeemed.json.idleMinutes, 20);
    assert.equal(fs.existsSync(pairFilePath(statePath)), false, 'Valid pairing code must be unlinked immediately on first use');
    const clientAsset = await gateReq('GET', '/__gate/client.js', { 'tailscale-user-login': ownerLogin });
    assert.equal(clientAsset.headers['cache-control'], 'no-store', '/__gate/client.js must serve Cache-Control: no-store');

    const cookie = String((Array.isArray(redeemed.headers['set-cookie']) ? redeemed.headers['set-cookie'][0] : redeemed.headers['set-cookie']) || '').split(';')[0];
    assert.ok(cookie.startsWith('__Host-depart_gate='));

    // Replaying the same code MUST fail
    const replay = await gateReq('POST', '/__gate/pair/verify', {
        'tailscale-user-login': ownerLogin,
        origin: 'https://new-host.example.ts.net',
    }, { code: good.code });
    assert.equal(replay.status, 403);

    // Paired session is freshForSetup -> /__gate/register/options succeeds for the NEW rpId and excludes only matching-host creds!
    const regOpts = await gateReq('POST', '/__gate/register/options', {
        'tailscale-user-login': ownerLogin,
        origin: 'https://new-host.example.ts.net',
        cookie,
    }, {});
    assert.equal(regOpts.status, 200);
    assert.equal(regOpts.json.rp.id, 'new-host.example.ts.net');
    assert.deepEqual(regOpts.json.excludeCredentials, [], 'Stale passkey from old-host must not be excluded on new-host');

    // 9. CLI end-to-end: stop Gate (releasing state.lock) then run offline `depart gate pair --json`, `gate status --json`, `gate revoke --json`
    await gate.close();
    const cfgPath = path.join(tmp, 'config.test.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        dataRoot: tmp,
        gate: { enabled: true, port: gatePort, hosts: ['new-host.example.ts.net'] },
    }, null, 2));
    const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/depart.mjs');
    const { execFileSync } = await import('node:child_process');
    const cliPair = JSON.parse(execFileSync(process.execPath, [binPath, 'gate', 'pair', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.match(cliPair.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){3}$/);
    assert.equal(cliPair.url, `https://new-host.example.ts.net/__gate/pair#${cliPair.code}`);
    const cliStatus = JSON.parse(execFileSync(process.execPath, [binPath, 'gate', 'status', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.ok(cliStatus.activePairings?.admin, 'CLI gate status must report active pairing for admin');
    assert.equal(cliStatus.accounts[0].passkeys, 1);
    assert.equal(cliStatus.accounts[0].passkeyHosts[0], 'old-host.example.ts.net');
    const cliRevoke = JSON.parse(execFileSync(process.execPath, [binPath, 'gate', 'revoke', '--json', '--config', cfgPath], { encoding: 'utf8' }));
    assert.equal(cliRevoke.revokedCode, true);
    assert.equal(hasActivePairingCode({ statePath }), false);
});

test('B2 & B10 (Relay/Voice): non-2xx pre-read & runHelperCompletion drain bodies without wedging GPU lane; openai-tts respects llmBusy; draining voice cancel unloads', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { runHelperCompletion } = await import('../server/relay/llm-backend.mjs');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');
    const { silentRefWav } = await import('../server/relay/voice/presets.mjs');
    const { createVoiceRelay } = await import('../server/relay/voice/index.mjs');

    // 1. B2a: Non-2xx /api/depart/pre-read drains upstream body and NEVER wedges door.active / subsequent story turns
    let compCount = 0;
    const mockFailOnceKcpp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: 'koboldcpp/b2-test-model' }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: compCount }));
            }
            if (req.url === '/v1/completions') {
                compCount++;
                if (compCount === 1) {
                    res.writeHead(500, { 'Content-Type': 'text/plain' });
                    return res.end('UPSTREAM_ERROR_BODY '.repeat(250));
                }
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('data: {"choices":[{"text":"Subsequent turn succeeded immediately."}]}\n\ndata: [DONE]\n\n');
                return res.end();
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockFailOnceKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockFailOnceKcpp.close(() => r())));

    const { srv, base, tmp } = await startTestServer(t, {
        prefix: 'dep-b2-b10-',
        makeOptions: (dir) => ({
            dataRoot: path.join(dir, 'data'),
            kcppPort: mockFailOnceKcpp.address().port,
            protectTries: false,
        }),
    });

    await fetch(`${base}/api/characters/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Guide', description: 'Narrator' }),
    });
    const longProse = 'The brass clock ticks softly in the stone corridor as lantern light gathers on the harbor steps. '.repeat(35);
    await fetch(`${base}/api/chats/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar_url: 'Guide.png',
            file_name: 'B2Story',
            chat: [
                { chat_metadata: { integrity: 'b2-int-1', depart: { title: 'B2Story' } } },
                { name: 'Guide', is_user: false, mes: longProse },
                { name: 'Traveler', is_user: true, mes: '> You step toward the harbor gate.' },
            ],
        }),
    });

    const builtPrompt = await (await fetch(`${base}/api/depart/build-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar: 'Guide.png',
            file: 'B2Story',
            generationType: 'normal',
            modelName: 'koboldcpp/b2-test-model',
            usePromptToken: true,
            stream: true,
        }),
    })).json();
    assert.ok(builtPrompt.promptToken, 'build-prompt must issue promptToken for pre-read');

    // Trigger non-2xx pre-read -> must drain error body and release door.active immediately!
    const preRes = await fetch(`${base}/api/depart/pre-read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar: 'Guide.png',
            file: 'B2Story',
            promptToken: builtPrompt.promptToken,
            lastStoryText: 'The brass clock ticks softly in the corridor.',
            modelName: 'koboldcpp/b2-test-model',
        }),
    });
    await preRes.text();
    assert.equal(preRes.status, 500, 'B2: pre-read must propagate upstream 500');
    assert.equal(compCount, 1, 'B2: pre-read must have hit /v1/completions');
    // Wait a tick for microtask release, then verify door.active === 0 and next turn succeeds cleanly
    for (let i = 0; i < 40 && srv.getRelay().engine.door.active > 0; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(srv.getRelay().engine.door.active, 0, 'B2: non-2xx /api/depart/pre-read must never wedge door.active');

    const turnRes = await fetch(`${base}/api/relay/start?id=b2turn1&avatar=Guide.png&chat=B2Story&type=normal&len=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' },
        body: JSON.stringify(builtPrompt.params),
    });
    assert.equal(turnRes.status, 200, 'B2: subsequent turn after non-2xx pre-read must succeed immediately');
    assert.equal(compCount, 2);
    assert.match(await turnRes.text(), /Subsequent turn succeeded immediately\./);

    // 2. B2b: runHelperCompletion drains non-2xx upstream body cleanly without wedging engine
    let helperCalls = 0;
    const mockHelperKcpp = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: 'koboldcpp/helper-b2' }));
            }
            if (req.url === '/v1/completions') {
                helperCalls++;
                if (helperCalls === 1) {
                    res.writeHead(502, { 'Content-Type': 'text/plain' });
                    return res.end('BAD_GATEWAY_PAYLOAD '.repeat(120));
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: 'Recovered helper reply' }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockHelperKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockHelperKcpp.close(() => r())));

    const helperEngine = createEngine({ kcppPort: mockHelperKcpp.address().port, protectTries: false, log: () => {} });
    await helperEngine.listen();
    t.after(() => helperEngine.close());
    const hFail = await runHelperCompletion({
        engine: helperEngine,
        rawBody: { prompt: 'Test helper', stream: false, max_tokens: 32 },
        ctx: { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'C' },
    });
    assert.equal(hFail.ok, false);
    assert.equal(hFail.status, 502);
    for (let i = 0; i < 40 && helperEngine.door.active > 0; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(helperEngine.door.active, 0, 'B2: non-2xx runHelperCompletion must release door.active');
    const hOk = await runHelperCompletion({
        engine: helperEngine,
        rawBody: { prompt: 'Test helper 2', stream: false, max_tokens: 32 },
        ctx: { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'C' },
    });
    assert.equal(hOk.ok, true);
    assert.equal(hOk.text, 'Recovered helper reply');

    // 3. B10a: openai-tts voice relay STILL respects llmBusy() for LLM casting (and wakes via onIdle when LLM finishes)
    let llmCastAttempts = 0;
    let fakeLlmIsBusy = true;
    const idleListeners = new Set();
    const emptyTtsRoot = path.join(tmp, 'empty-tts-root');
    fs.mkdirSync(emptyTtsRoot, { recursive: true });
    const fakeVoiceDirs = {
        root: path.join(tmp, 'vuser'),
        chats: path.join(tmp, 'vuser', 'chats'),
        worlds: path.join(tmp, 'vuser', 'worlds'),
    };
    fs.mkdirSync(path.join(fakeVoiceDirs.chats, 'Guide'), { recursive: true });
    fs.mkdirSync(fakeVoiceDirs.worlds, { recursive: true });
    const castMes = 'Lyra and Bram enter the dim stone room together.\n\n"Who goes there?"\n\n"Just us."';
    fs.writeFileSync(
        path.join(fakeVoiceDirs.worlds, 'CastBook.json'),
        JSON.stringify({
            entries: {
                0: { uid: 0, comment: 'Lyra', depart_type: 'character', key: ['Lyra'], content: 'Lyra is a young scholar.' },
                1: { uid: 1, comment: 'Bram', depart_type: 'character', key: ['Bram'], content: 'Bram is a gruff blacksmith.' },
            },
        }),
    );
    fs.writeFileSync(
        path.join(fakeVoiceDirs.chats, 'Guide', 'CastStory.jsonl'),
        `${JSON.stringify({ chat_metadata: { integrity: 'cast-b10-1', depart: { book: 'CastBook' } } })}\n`
        + `${JSON.stringify({ is_user: false, mes: castMes })}\n`,
    );
    const vRelay = createVoiceRelay({
        memory: createMemoryStore(),
        userKey: () => 'default-user',
        engine: {
            busy: false,
            onIdle: (fn) => { idleListeners.add(fn); return () => idleListeners.delete(fn); },
            modelName: async () => 'koboldcpp/test-cast',
            modelProps: async () => null,
            complete: async () => {
                llmCastAttempts++;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ choices: [{ text: '{"1":"Lyra","2":"Bram"}' }] }),
                    text: async () => '{"choices":[{"text":"{\\"1\\":\\"Lyra\\",\\"2\\":\\"Bram\\"}"}]}',
                    drain: () => {},
                };
            },
        },
        tts: { backend: 'openai-tts', endpoint: 'http://127.0.0.1:9', root: emptyTtsRoot },
        busy: () => false,       // ttsBusy is false for openai-tts!
        llmBusy: () => fakeLlmIsBusy, // llmBusy reflects active LLM!
    });
    t.after(() => vRelay.close());
    const invokeVoice = (body) => new Promise((resolve) => {
        const req = Object.assign(new EventEmitter(), {
            body,
            user: { profile: { handle: 'default-user', role: 'admin' }, directories: fakeVoiceDirs },
        });
        const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: {},
            setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
            set(k, v) {
                if (k && typeof k === 'object') {
                    for (const [hk, hv] of Object.entries(k)) this.headers[hk.toLowerCase()] = hv;
                } else {
                    this.headers[String(k).toLowerCase()] = v;
                }
                return this;
            },
            status(c) { this.statusCode = c; return this; },
            json(obj) { resolve({ status: this.statusCode, json: obj }); return this; },
            end() { resolve({ status: this.statusCode }); return this; },
        });
        vRelay.handle(req, res);
    });
    const planP = invokeVoice({ action: 'plan', avatar: 'Guide.png', file: 'CastStory', integrity: 'cast-b10-1', books: ['CastBook'], index: 0, mode: 'full', expected: castMes });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(llmCastAttempts, 0, 'B10: openai-tts must STILL respect llmBusy() and hold LLM casting while LLM is busy');
    fakeLlmIsBusy = false;
    for (const fn of [...idleListeners]) fn();
    const planRes = await planP;
    assert.equal(planRes.status, 200);
    assert.equal(llmCastAttempts, 1, 'B10: LLM casting must wake immediately via onIdle once llmBusy clears');

    // 4. B10b: voice/worker.mjs cancelMatching immediately unloads a draining job (and Try jobs) without waiting for cancelTimeoutMs
    let wKills = 0;
    const sampleWav = silentRefWav();
    const drainWorker = createSpeechWorker(() => false, {
        backend: 'mlx',
        available: () => true,
        cancelTimeoutMs: 10_000,
        launch: () => {
            const proc = new EventEmitter();
            proc.stdout = new PassThrough();
            proc.stdin = new PassThrough();
            proc.pid = 77001;
            proc.exitCode = null;
            proc.kill = () => { wKills++; proc.exitCode = -9; };
            setImmediate(() => proc.stdout.write('imported\n'));
            return proc;
        },
    });
    t.after(() => drainWorker.close());
    const acDrain = new AbortController();
    const pDrain = drainWorker.render({ text: 'Slow line', audio: sampleWav, _user: 'alice' }, acDrain.signal);
    await new Promise(r => setTimeout(r, 30));
    // Abort enters cooperative draining (child ignores cancel cmd; 10s cancelTimeoutMs has NOT elapsed)
    acDrain.abort();
    await assert.rejects(() => pDrain);
    assert.equal(wKills, 0, 'Cooperative cancel initially enters draining without SIGKILL');
    // cancelMatching on the draining user MUST unload immediately!
    drainWorker.cancelMatching({ user: 'alice' });
    assert.equal(wKills, 1, 'B10: cancelMatching must immediately unload a matching draining worker job');
});

test('Playtest P2-3, P2-5, P3-1 & P3-3 regressions: 0-byte turn error + no replay, admin recovery 503 detail, unwrapped helper error JSON, and kept Try fork casting', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { Readable } = await import('node:stream');
    const { createTurnRelay } = await import('../server/relay/turns.mjs');
    const { createMemoryStore } = await import('../server/relay/memory.mjs');
    const { runHelperCompletion } = await import('../server/relay/llm-backend.mjs');
    const { createFrontDoor } = await import('../server/relay/front-door.mjs');
    const { castWithLlm } = await import('../server/relay/voice/cast.mjs');

    // 1. P2-3: 0-byte normal 200 SSE stream marks job as error and does NOT replay dead 0-byte job on retry
    let upstreamCalls = 0;
    const mockTurnEngine = {
        backend: 'koboldcpp',
        door: { listening: true },
        complete: async () => {
            upstreamCalls++;
            if (upstreamCalls === 1) {
                return { ok: true, status: 200, statusText: 'OK', body: Readable.from([]), text: async () => '' };
            }
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                body: Readable.from([Buffer.from('data: {"choices":[{"text":"Recovered text."}]}\n\ndata: [DONE]\n\n')]),
                text: async () => '',
            };
        },
        abort: async () => ({ ok: true, status: 200 }),
    };
    const relay = createTurnRelay({ engine: mockTurnEngine, userKey: () => 'u1', memory: createMemoryStore() });
    t.after(() => relay.shutdown());

    const routes = new Map();
    relay.registerRoutes({
        post: (p, fn) => routes.set(`POST ${p}`, fn),
        get: (p, fn) => routes.set(`GET ${p}`, fn),
    });
    const callRoute = (key, { query = {}, body = {}, headers = {} } = {}) => new Promise((resolve) => {
        const req = Object.assign(new EventEmitter(), {
            query,
            body,
            headers,
            user: { profile: { handle: 'u1', role: 'admin' } },
        });
        const chunks = [];
        let statusCode = 200;
        const resHeaders = {};
        const res = Object.assign(new EventEmitter(), {
            headersSent: false,
            status(c) { statusCode = c; return this; },
            set(k, v) {
                if (typeof k === 'object') Object.assign(resHeaders, k);
                else resHeaders[String(k).toLowerCase()] = v;
                return this;
            },
            type(v) { resHeaders['content-type'] = v; return this; },
            flushHeaders() { this.headersSent = true; },
            write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); },
            send(b) { this.headersSent = true; chunks.push(Buffer.from(String(b))); this.end(); },
            json(obj) { this.headersSent = true; chunks.push(Buffer.from(JSON.stringify(obj))); this.end(); },
            end() { resolve({ status: statusCode, headers: resHeaders, text: Buffer.concat(chunks).toString('utf8') }); },
        });
        void routes.get(key)(req, res);
    });

    const turnBody = { api_type: 'koboldcpp', stream: true, prompt: 'Empty reply test prompt' };
    const first = await callRoute('POST /start', {
        query: { id: 'p23job01', avatar: 'Guide.png', chat: 'Story1', type: 'normal', len: '2', device: 'dev1' },
        body: turnBody,
    });
    assert.ok(first.status === 200 || first.status === 502);
    const stFirst = await callRoute('GET /status', { query: { id: 'p23job01' } });
    const stJson = JSON.parse(stFirst.text);
    assert.equal(stJson.state, 'error', 'P2-3: 0-byte normal completion must transition job to error, not done');
    assert.match(stJson.error, /empty reply/i);

    const retry = await callRoute('POST /start', {
        query: { id: 'p23job02', avatar: 'Guide.png', chat: 'Story1', type: 'normal', len: '2', device: 'dev1' },
        body: turnBody,
    });
    assert.equal(retry.status, 200);
    assert.equal(upstreamCalls, 2, 'P2-3: retry after 0-byte error must NOT replay dead 0-byte job');
    assert.match(retry.text, /Recovered text\./);

    // 2. P3-1: runHelperCompletion unwraps JSON { error } from 503 responses instead of double-encoding
    const helperRes = await runHelperCompletion({
        engine: {
            complete: async () => ({
                ok: false,
                status: 503,
                statusText: 'Service Unavailable',
                text: async () => JSON.stringify({ error: 'Engine unavailable' }),
                drain: () => {},
            }),
        },
        rawBody: { prompt: 'hi', max_tokens: 16 },
        ctx: { user: 'u1', role: 'member' },
    });
    assert.equal(helperRes.ok, false);
    assert.equal(helperRes.status, 503);
    assert.equal(helperRes.errorText, 'Engine unavailable', 'P3-1: runHelperCompletion must unwrap JSON error text cleanly');

    // 3. P2-5: front-door 503 during RECOVERY surfaces reason for admin non-Try, while hiding details from members/Tries
    const fakeLlm = {
        backend: 'koboldcpp',
        host: '127.0.0.1',
        port: 9,
        capabilities: { supportsTryGuard: true, canBorrowKv: false },
        sanitizeBody: (b) => ({ ...b }),
        memory: async () => 32,
        destroy: () => {},
        requestJson: async () => ({ ok: false, status: 503 }),
        getRestoreTarget: () => '',
    };
    const fd = createFrontDoor({
        backend: fakeLlm,
        scheduler: createStandaloneScheduler({ scrubAfter: 1000 }),
        kvCache: {},
        telemetry: { record: () => {}, reset: () => {} },
        isClosing: () => false,
        recover: async () => false,
        log: () => {},
        options: { adminPassword: () => 'pw', log: () => {} },
        timing: { scrubAfter: 1000 },
    });
    await fd.listen();
    t.after(() => fd.close());
    // While supportsTryGuard waitForGuard is still in checking/recovery, admin non-Try gets recovery details, member gets generic Engine unavailable
    assert.equal(fd.hasRecovery(), true);
    const admin503 = await fd.complete({ body: { prompt: 'hi' }, ctx: { user: 'admin', role: 'admin' } });
    assert.equal(admin503.status, 503);
    const admin503Json = await admin503.json();
    assert.notEqual(admin503Json.error, 'Engine unavailable', 'P2-5: admin 503 must surface plain-English recovery reason');
    assert.match(admin503Json.error, /Story AI|KoboldCpp/i, 'P2-5: admin 503 must surface actionable recovery message');
    assert.ok(admin503Json.recovery?.reason, 'P2-5: admin 503 must include recovery metadata');

    const member503 = await fd.complete({ body: { prompt: 'hi' }, ctx: { user: 'alice', role: 'member' } });
    assert.equal(member503.status, 503);
    const member503Json = await member503.json();
    assert.equal(member503Json.error, 'Engine unavailable', 'P2-5: member 503 must remain generic');
    assert.equal(member503Json.recovery, undefined, 'P2-5: member 503 must not expose internal recovery details');

    // 4. P3-3: voice/cast.mjs allows LLM speaker casting for kept Try forks (forkOf.keptAt set), while still blocking unkept Depart Try names
    let castCalls = 0;
    const castEngine = {
        busy: false,
        modelName: async () => 'koboldcpp/test-cast',
        modelProps: async () => null,
        complete: async () => {
            castCalls++;
            return {
                ok: true,
                status: 200,
                json: async () => ({ choices: [{ text: '{"1":"Lyra"}' }] }),
                text: async () => '{"choices":[{"text":"{\\"1\\":\\"Lyra\\"}"}]}',
                drain: () => {},
            };
        },
    };
    const castSample = {
        candidates: ['Lyra', 'Bram'],
        paragraphs: ['Lyra smiled. "Hello there."'],
        questions: [{ id: 1, quote: 'Hello there.' }],
    };
    const blockedUnkept = await castWithLlm(castEngine, castSample, AbortSignal.timeout(2000), {
        ctx: { file: 'Depart Try 11111111-2222-3333-4444-555555555555', meta: { depart: {} } },
    });
    assert.equal(blockedUnkept, null, 'P3-3: unkept Depart Try must still block LLM speaker casting');
    assert.equal(castCalls, 0);

    const allowedKept = await castWithLlm(castEngine, castSample, AbortSignal.timeout(2000), {
        ctx: { file: 'Depart Try 11111111-2222-3333-4444-555555555555', meta: { depart: { forkOf: { keptAt: Date.now() } } } },
    });
    assert.deepEqual(allowedKept, { 1: 'Lyra' }, 'P3-3: kept Try fork with forkOf.keptAt must restore LLM speaker casting');
    assert.equal(castCalls, 1);
});

test('Wave 1 structural regressions (recoverCommits resilience, .PNG catalog, settings CAS/array, Try character guard, .webp & settings.json cleanup)', async (t) => {
    const { recoverCommits } = await import('../server/commit-files.mjs');
    const { paintedPicturesInText, deletePaintedPictures, tidyStories } = await import('../server/relay/cleanup.mjs');

    // 1. recoverCommits continues past a corrupt journal and still reconciles healthy journals
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-w1-srv-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const badTx = path.join(tmp, `.depart-tx-${'0'.repeat(32)}`);
    fs.mkdirSync(badTx, { mode: 0o700 });
    fs.writeFileSync(path.join(badTx, 'plan.json'), '{not-valid-json');
    const goodTx = path.join(tmp, `.depart-tx-${'1'.repeat(32)}`);
    fs.mkdirSync(goodTx, { mode: 0o700 });
    fs.writeFileSync(path.join(goodTx, 'plan.json'), JSON.stringify({
        version: 1,
        markerIndex: 0,
        entries: [{ op: 'delete', from: 'already-gone.jsonl', id: '0/0', size: 1, sha256: 'dead' }],
    }));
    const warns = [];
    recoverCommits(tmp, { log: (m) => warns.push(m) });
    assert.equal(fs.existsSync(goodTx), false, 'healthy journal must still be cleaned up after a corrupt journal');
    assert.ok(warns.length >= 1, 'corrupt journal must log a warning');

    // 2. Live server: uppercase .PNG character card visible in /api/stories, settings array 400 + missing-base CAS 409, character Try-marker 409
    const { srv, base, postJson: post } = await startTestServer(t, { prefix: 'dep-w1-cat-', disableRelay: true });
    fs.mkdirSync(srv.userDirs.characters, { recursive: true });
    fs.writeFileSync(path.join(srv.userDirs.characters, 'UpperGuide.PNG'), writePngCard({ name: 'UpperGuide', description: 'Case-insensitive card' }));
    const saveUpper = await post('/api/chats/save', {
        avatar_url: 'UpperGuide.PNG',
        file_name: 'UpperStory',
        chat: [
            { chat_metadata: { integrity: 'up-1', depart: { title: 'Upper Story', worldRules: { enabled: true, name: 'Harbour Pack', tags: ['sea'] } } } },
            { is_user: false, mes: 'The gulls wheel.' },
        ],
    });
    assert.equal(saveUpper.status, 200);
    const lib = await (await fetch(`${base}/api/stories`)).json();
    assert.ok(lib.stories.some(s => s.file === 'UpperStory'), 'uppercase .PNG character story must be indexed in /api/stories');
    const wrSources = await (await fetch(`${base}/api/depart/world-rules/sources`)).json();
    assert.ok(wrSources.stories.some(s => s.rulesName === 'Harbour Pack'), '/api/depart/world-rules/sources must read worldRulesSummary from StoryCatalog');

    const arrSet = await post('/api/settings/save', ['not', 'an', 'object']);
    assert.equal(arrSet.status, 400, '/api/settings/save must reject JSON arrays with 400');
    const seedSet = await post('/api/settings/save', { pictureCards: [{ id: 'c1', name: 'Rowan' }], pictureCardsRevision: 1 });
    assert.equal(seedSet.status, 200);
    const missingBaseSet = await post('/api/settings/save', { pictureCards: [{ id: 'c1', name: 'Clobber' }], pictureCardsRevision: 2 });
    assert.equal(missingBaseSet.status, 409, '/api/settings/save with pictureCards and missing pictureCardsBaseRevision must return 409');

    const tryCharCreate = await post('/api/characters/create', { name: 'Leaky', description: 'See /api/relay/memory/abc/pic.png' });
    assert.equal(tryCharCreate.status, 409, '/api/characters/create must reject Try markers');

    // 3. cleanup.mjs: .webp recognized, Picture Card images in settings.json & Try tryPictureCards protected, re-bound book clears state.unused
    const webpRel = 'user/images/Guide/depart-20261223-1-1.webp';
    const tryCardRel = 'user/images/Guide/depart-20261223-2-2.png';
    assert.equal(paintedPicturesInText(`{"url":"${webpRel}"}`).has(webpRel), true, 'paintedPicturesInText must recognize .webp');

    const cTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-w1-cln-'));
    t.after(() => fs.rmSync(cTmp, { recursive: true, force: true }));
    const cDirs = {
        root: cTmp,
        chats: path.join(cTmp, 'chats'),
        groupChats: path.join(cTmp, 'g'),
        worlds: path.join(cTmp, 'worlds'),
        backups: path.join(cTmp, 'backups'),
        userImages: path.join(cTmp, 'user', 'images'),
    };
    fs.mkdirSync(path.join(cDirs.userImages, 'Guide'), { recursive: true });
    fs.mkdirSync(path.join(cDirs.chats, 'Guide'), { recursive: true });
    fs.mkdirSync(cDirs.worlds, { recursive: true });
    const webpAbs = path.join(cDirs.userImages, 'Guide', 'depart-20261223-1-1.webp');
    const tryCardAbs = path.join(cDirs.userImages, 'Guide', 'depart-20261223-2-2.png');
    fs.writeFileSync(webpAbs, Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1'));
    fs.writeFileSync(tryCardAbs, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(cTmp, 'settings.json'), JSON.stringify({ pictureCards: [{ id: 'p1', portrait: `/${webpRel}` }] }));
    const fakeMem = {
        all: () => [{
            chat: [{ chat_metadata: { depart: { tryPictureCards: [{ id: 'p2', portrait: `/${tryCardRel}` }] } } }],
            books: new Map(),
            shared: new Map(),
            originals: new Map(),
        }],
    };
    const delProtected = await deletePaintedPictures(cDirs, new Set([webpRel, tryCardRel]), {
        memory: fakeMem,
        isPathUnderParent: (parent, child) => path.resolve(child).startsWith(path.resolve(parent) + path.sep),
    });
    assert.equal(delProtected, 0, 'deletePaintedPictures must preserve images referenced in settings.json and Try tryPictureCards');
    assert.equal(fs.existsSync(webpAbs), true);
    assert.equal(fs.existsSync(tryCardAbs), true);

    // Re-bound Chat Book clears stale state.unused entry
    fs.writeFileSync(path.join(cDirs.worlds, 'Chat Book Rebound.json'), '{"entries":{}}');
    fs.writeFileSync(path.join(cDirs.chats, 'Guide', 'Bound.jsonl'), `${JSON.stringify({ chat_metadata: { book: 'Chat Book Rebound' } })}\n`);
    const unusedState = { unused: new Map([['book:Chat Book Rebound', Date.now() - 10_000_000]]) };
    await tidyStories(cDirs, unusedState, { memory: { all: () => [] }, sanitize: s => s, isPathUnderParent: () => true });
    assert.equal(unusedState.unused.has('book:Chat Book Rebound'), false, 'tidyStories must clear state.unused when a Chat Book is re-bound');
});

test('Wave 2 Pillar 4 regressions (openai-compat unreachable modelName, memory-cache guard.release, memory renameParent version, painter duplicate item.id)', async (t) => {
    const { createLlmBackend } = await import('../server/relay/llm-backend.mjs');
    const { createPainter } = await import('../server/relay/painter.mjs');

    // 1. openai-compat modelName() returns null when upstream /v1/models is unreachable/empty
    const emptyServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
    });
    await new Promise(r => emptyServer.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => emptyServer.close(() => r())));
    const compat = createLlmBackend({
        backend: 'openai-compat',
        kcppHost: '127.0.0.1',
        kcppPort: emptyServer.address().port,
        model: 'configured-static-model',
    });
    t.after(() => compat.destroy());
    assert.equal(await compat.modelName(), null, 'openai-compat modelName() must return null when /v1/models returns empty');

    // 2. memory-cache borrow() always calls guard.release() when save fails after guard.reserve()
    let released = 0;
    const kvCache = createKvBorrowCache();
    const fakeKcpp = async (ep) => {
        if (ep === '/api/extra/perf') return { ok: true, json: { idle: true, queue: 0, total_gens: 1, quiet: true } };
        if (ep === '/api/v1/model') return { ok: true, json: { result: 'koboldcpp/test-model' } };
        if (ep === '/api/admin/check_state') return { ok: true, json: { success: true, new_tokens: 8000, new_state_size: 1024 * 1024, old_states: [{ tokens: 0, size: 0 }] } };
        if (ep === '/api/admin/save_state') return { ok: true, json: { success: false } };
        return { ok: true, json: { success: true } };
    };
    const fakeGuard = {
        key: 'G1',
        reserved: false,
        async reserve() { this.reserved = true; return true; },
        async release() { this.reserved = false; released++; return true; },
    };
    const borrowed = await kvCache.borrow(fakeKcpp, async () => 32, () => true, fakeGuard, { kvBorrow: true });
    assert.equal(borrowed, null);
    assert.equal(released, 1, 'memory-cache must call guard.release() on save_state failure after reserve()');

    // 3. memory.renameParent() bumps story.version and normalizes avatar
    const mem = createMemoryStore();
    const st = mem.create('u1', { avatar: 'Guide.png', file: 'Depart Try a1', parent: 'Orig', isolated: true });
    mem.saveChat('u1', st, [{ chat_metadata: { depart: { forkOf: { chat: 'Orig' } } } }]);
    const vBefore = st.version;
    mem.renameParent('u1', 'Guide.PNG', 'Orig', 'Renamed');
    assert.equal(st.parent, 'Renamed');
    assert.ok(st.version > vBefore, 'renameParent must bump story.version');

    // 4. painter cleanItems deduplicates duplicate item.id within one batch
    const seenIds = [];
    const mockSd = http.createServer((req, res) => {
        req.resume();
        const png1x1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ images: [png1x1] }));
    });
    await new Promise(r => mockSd.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { mockSd.closeAllConnections?.(); mockSd.close(() => r()); }));
    const p = createPainter({
        provider: 'sd-webui',
        endpoint: `http://127.0.0.1:${mockSd.address().port}`,
        unloadLlm: false,
        engine: { busy: false, backend: 'openai-compat', enqueueExclusive: () => {}, cancelQueued: () => false },
        log: () => {},
    });
    const jid = p.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'C',
        items: [
            { id: 'dup', prompt: 'One', seed: 1 },
            { id: 'dup', prompt: 'Two', seed: 2 },
        ],
        save: (_bytes, name) => { seenIds.push(name); return `/user/images/A/${name}`; },
    });
    for (let i = 0; i < 60 && !p.status(jid, 'u1')?.endedAt; i++) await new Promise(r => setTimeout(r, 15));
    const finalStatus = p.status(jid, 'u1');
    const resultIds = (finalStatus.results || []).map(r => r.id);
    assert.equal(resultIds.length, 2, 'cleanItems must deduplicate colliding item.id values so both items complete');
    assert.notEqual(resultIds[0], resultIds[1], 'deduplicated items must have distinct item.id values');
    assert.equal(seenIds.length, 2);
    assert.notEqual(seenIds[0], seenIds[1], 'deduplicated items must save to distinct filenames');
});

test('Warm persistent painter stays loaded across consecutive paints and unloads cleanly on LLM turn, swapModel, TTS handoff, or Try discard', async (t) => {
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { createPainter } = await import('../server/relay/painter.mjs');
    const repoRoot = path.resolve(TESTS_DIR, '..');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-warm-paint-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Real Python unit test for server/relay/painter.py --daemon (_WarmModelCache reuse, model switch release, and shutdown cleanup)
    const pyCheck = spawnSync('python3', ['-c', `
import io, json, sys, types
sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, 'server/relay'))})
import painter

events = []
loads = []
releases = []

def fake_emit(**kw):
    events.append(kw)

class FakeImg:
    def __init__(self, tag):
        self.tag = tag
    @property
    def image(self):
        return self
    def convert(self, mode):
        return self
    def save(self, buf, fmt, **kw):
        buf.write(b"\\xff\\xd8\\xff\\xe0" + self.tag.encode("ascii"))

class FakeModel:
    def __init__(self, spec):
        self.spec = spec
    def generate_image(self, **kw):
        return FakeImg(self.spec.get("kind", "z"))

painter.emit = fake_emit
painter.load_custom_model = lambda spec, loras=(): (loads.append((spec.get("kind"), spec.get("path"), loras)), FakeModel(spec))[1]
painter.release_metal_cache = lambda: releases.append("clear")
painter.editor_available = lambda: False
painter.qwen21_available = lambda: False
painter.keep = lambda item, image, q: item.update(_jpeg=b"\\xff\\xd8\\xff\\xe0ok", _pic=image)

lines = [
    json.dumps({"model": "/fake/z", "quality": 90, "items": [{"id": "a1", "prompt": "forest", "seed": 1, "width": 512, "height": 512, "refs": False, "image_model": {"kind": "z-image-turbo", "path": "/fake/z", "name": "Z"}}]}),
    json.dumps({"model": "/fake/z", "quality": 90, "items": [{"id": "a2", "prompt": "forest 2", "seed": 2, "width": 512, "height": 512, "steps": 6, "refs": False, "image_model": {"kind": "z-image-turbo", "path": "/fake/z", "name": "Z"}}]}),
    json.dumps({"model": "/fake/z", "quality": 90, "items": [{"id": "b1", "prompt": "castle", "seed": 3, "width": 512, "height": 512, "refs": False, "image_model": {"kind": "flux-schnell", "path": "/fake/flux", "name": "Flux"}}]}),
    json.dumps({"cmd": "shutdown"}),
]
sys.stdin = io.StringIO("\\n".join(lines) + "\\n")
painter.run_daemon()
print(json.dumps({"events": events, "loads": loads, "releases": len(releases)}))
`], { encoding: 'utf8', timeout: 15000 });
    assert.equal(pyCheck.status, 0, `painter.py --daemon test failed: ${pyCheck.stderr}`);
    const pyOut = JSON.parse(pyCheck.stdout.trim());
    assert.equal(pyOut.loads.length, 2, 'Jobs 1 & 2 with same model must load once; Job 3 with new model loads second');
    assert.ok(pyOut.releases >= 2, 'Model switch and shutdown must both release Metal cache');
    const loadedEvents = pyOut.events.filter(e => e.event === 'loaded');
    assert.equal(loadedEvents.length, 3);
    assert.equal(loadedEvents[0].reused, false);
    assert.equal(loadedEvents[1].reused, true, 'Consecutive job on same model must report reused=true');
    assert.equal(loadedEvents[2].reused, false, 'Switching image model must reload cleanly');
    assert.equal(pyOut.events.filter(e => e.event === 'done').length, 3);
    assert.ok(pyOut.events.some(e => e.event === 'bye'));

    // 2. End-to-end Engine + Daemon Painter integration
    const logFile = path.join(tmp, 'daemon.log');
    const daemonScript = path.join(tmp, 'fake_daemon.mjs');
    fs.writeFileSync(daemonScript, `
import fs from 'node:fs';
import readline from 'node:readline';
const logPath = ${JSON.stringify(logFile)};
fs.appendFileSync(logPath, 'SPAWN\\n');
process.stdout.write(JSON.stringify({ event: 'ready' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.cmd === 'shutdown') {
        fs.appendFileSync(logPath, 'SHUTDOWN\\n');
        process.stdout.write(JSON.stringify({ event: 'bye' }) + '\\n');
        process.exit(0);
    }
    fs.appendFileSync(logPath, 'JOB:' + (msg.items?.[0]?.id || '') + '\\n');
    process.stdout.write(JSON.stringify({ event: 'loaded', seconds: 0.01, reused: true }) + '\\n');
    for (const it of msg.items || []) {
        process.stdout.write(JSON.stringify({ event: 'done', id: it.id, seconds: 0.02, jpeg: Buffer.from('jpeg-ok').toString('base64'), engine: 'FakeDaemon' }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ event: 'finished', seconds: 0.03 }) + '\\n');
});
`);

    const timeline = [];
    let loadedModel = 'main-model';
    let unloadCalls = 0;
    let restoreCalls = 0;
    let swapCalls = 0;
    let completeCalls = 0;
    const fakeKcpp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = {};
            try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: loadedModel }));
            }
            if (req.url === '/api/admin/reload_config') {
                if (body.filename === 'unload_model') {
                    unloadCalls++;
                    loadedModel = 'koboldcpp/Inactive';
                    timeline.push('kcpp:unload');
                } else {
                    restoreCalls++;
                    if (body.filename === 'next.kcpps') swapCalls++;
                    loadedModel = body.filename === 'next.kcpps' ? 'koboldcpp/next-model' : 'koboldcpp/main-model';
                    timeline.push(`kcpp:load:${body.filename}`);
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true }));
            }
            if (req.url === '/v1/completions') {
                completeCalls++;
                timeline.push('kcpp:complete');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: 'Story reply.' }], usage: { prompt_tokens: 10, completion_tokens: 3 } }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        });
    });
    await new Promise(r => fakeKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { fakeKcpp.closeAllConnections?.(); fakeKcpp.close(() => r()); }));

    const engine = createEngine({
        backend: 'koboldcpp',
        kcppPort: fakeKcpp.address().port,
        protectTries: false,
        adminPassword: () => 'pw',
        memory: async () => 32,
        timing: { unload: 5000, load: 5000, holdMax: 10000, settle: 10, poll: 15 },
        log: () => {},
    });
    await engine.listen();
    engine.setRestoreTarget('main.kcpps');

    const modelDir = path.join(tmp, 'model');
    fs.mkdirSync(modelDir, { recursive: true });
    const painter = createPainter({
        engine,
        adminPassword: () => 'pw',
        provider: 'mflux',
        python: process.execPath,
        script: daemonScript,
        daemonScript: true,
        model: modelDir,
        log: () => {},
    });
    t.after(async () => { await painter.close(); });

    const waitPaintDone = async (jid) => {
        for (let i = 0; i < 200; i++) {
            const st = painter.status(jid, 'u1');
            if (st?.endedAt) return st;
            await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Paint job ${jid} timed out`);
    };

    // Paint 1 -> unloads KoboldCpp once, spawns daemon once, stays warm (0 restores!)
    const j1 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Story',
        items: [{ id: 'p1', prompt: 'Lantern in rain', seed: 11 }],
        save: (name) => `/user/images/A/${name}`,
    });
    const s1 = await waitPaintDone(j1);
    assert.equal(s1.phase, 'done');
    assert.equal(s1.results.length, 1);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(unloadCalls, 1);
    assert.equal(restoreCalls, 0, 'KoboldCpp must stay unloaded while painter is warm');
    assert.equal(engine.isWarmExclusive, true);
    assert.equal(painter.isWarmStandby, true);
    assert.equal(painter.busy, false);

    // Paint 2 -> reuses BOTH the warm daemon AND unloaded KoboldCpp!
    const j2 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Story',
        items: [{ id: 'p2', prompt: 'Lantern in rain 2', seed: 12 }],
        save: (name) => `/user/images/A/${name}`,
    });
    const s2 = await waitPaintDone(j2);
    assert.equal(s2.phase, 'done');
    assert.equal(s2.results.length, 1);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(unloadCalls, 1, 'Consecutive paint must NOT re-unload KoboldCpp');
    assert.equal(restoreCalls, 0, 'Consecutive paint must NOT reload KoboldCpp in between');
    const logAfter2 = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(logAfter2.filter(l => l === 'SPAWN').length, 1, 'Consecutive paints must reuse the exact same warm daemon process');
    assert.deepEqual(logAfter2.filter(l => l.startsWith('JOB:')), ['JOB:p1', 'JOB:p2']);

    // Non-paint LLM turn -> shuts down daemon FIRST, restores KoboldCpp, serves turn!
    const llmRes = await engine.complete({
        body: { prompt: 'Hello story', max_tokens: 16, stream: false },
        ctx: { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Story' },
    });
    assert.equal(llmRes.status, 200);
    await llmRes.text();
    assert.equal(restoreCalls, 1, 'LLM turn must restore KoboldCpp from warm painter standby');
    assert.equal(completeCalls, 1);
    assert.equal(engine.isWarmExclusive, false);
    assert.equal(painter.daemonActive, false);
    assert.ok(fs.readFileSync(logFile, 'utf8').includes('SHUTDOWN'), 'Warm daemon must receive graceful shutdown before LLM restores');

    // Paint 3 -> re-warms -> swapModel hands off directly without restoring old model!
    const j3 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Story',
        items: [{ id: 'p3', prompt: 'Third shot', seed: 13 }],
        save: (name) => `/user/images/A/${name}`,
    });
    await waitPaintDone(j3);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(engine.isWarmExclusive, true);
    assert.equal(await engine.swapModel('next.kcpps'), true);
    assert.equal(swapCalls, 1);
    assert.equal(restoreCalls, 2, 'swapModel from warm standby must load next.kcpps directly without restoring old model');
    assert.equal(painter.daemonActive, false);

    // Paint 4 in a Try -> bypasses warm daemon (isolated one-shot child), never enters warm standby, and immediately restores active story model (next.kcpps)!
    const j4 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Depart Try 9', tryId: 'try-priv-9',
        items: [{ id: 'p4', prompt: 'Private shot', seed: 14 }],
        save: (name) => `/api/relay/memory/try-priv-9/${name}`,
    });
    await waitPaintDone(j4);
    for (let i = 0; i < 100 && restoreCalls < 3; i++) {
        await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(engine.isWarmExclusive, false, 'Try paint must never enter warm painter standby');
    assert.equal(painter.daemonActive, false, 'Try paint must bypass warm daemon');
    assert.equal(restoreCalls, 3, 'Try paint must immediately restore story model');
    assert.equal(loadedModel, 'koboldcpp/next-model');

    // Paint 5 -> explicit non-paint GPU handoff (e.g. local TTS onNeedGpu calling painter.releaseWarm())
    const j5 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Story',
        items: [{ id: 'p5', prompt: 'Fifth shot', seed: 15 }],
        save: (name) => `/user/images/A/${name}`,
    });
    await waitPaintDone(j5);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(painter.isWarmStandby, true);
    let warmReleasedFired = false;
    const unsub = painter.onWarmReleased(() => { warmReleasedFired = true; });
    assert.equal(painter.releaseWarm(), true);
    for (let i = 0; i < 100 && (engine.isWarmExclusive || painter.daemonActive || restoreCalls < 4); i++) {
        await new Promise(r => setTimeout(r, 15));
    }
    unsub();
    assert.equal(warmReleasedFired, true, 'onWarmReleased must notify subscribers when daemon exits');
    assert.equal(engine.isWarmExclusive, false);
    assert.equal(painter.daemonActive, false);
    assert.equal(restoreCalls, 4);
});

test('C2 Painter Subprocess Gate: daemon and one-shot yield/requeue, item error/fatal/exit, cancel/timeout, and Try stderr/redaction', async (t) => {
    const { createPainter } = await import('../server/relay/painter.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-w0c-paint-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const modelDir = path.join(tmp, 'model');
    fs.mkdirSync(modelDir, { recursive: true });
    const probeLog = path.join(tmp, 'probe.jsonl');
    const scriptPath = path.join(tmp, 'fake_painter_gate.mjs');
    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const probePath = ${JSON.stringify(probeLog)};
const isDaemon = process.argv.includes('--daemon');
const jpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString('base64');

function emit(obj) {
    process.stdout.write(JSON.stringify(obj) + '\\n');
}

function recordProbe(msg) {
    let stderrCharDev = false;
    try { stderrCharDev = fs.fstatSync(2).isCharacterDevice(); } catch { /* ignore */ }
    fs.appendFileSync(probePath, JSON.stringify({
        daemon: isDaemon,
        stderrCharDev,
        ids: (msg.items || []).map(x => x.id),
        firstPrompt: msg.items?.[0]?.prompt || '',
    }) + '\\n');
}

async function runJob(msg) {
    recordProbe(msg);
    const items = Array.isArray(msg.items) ? msg.items : [];
    const firstPrompt = String(items[0]?.prompt || '');
    emit({ event: 'loaded', seconds: 0.01 });

    if (firstPrompt.includes('HANG_FOREVER')) {
        setInterval(() => {}, 60000);
        await new Promise(() => {});
        return;
    }
    if (firstPrompt.includes('FATAL_FINISHED')) {
        emit({ event: 'fatal', message: 'FATAL_CANARY_8821' });
        emit({ event: 'finished', seconds: 0.01 });
        return;
    }
    if (firstPrompt.includes('FATAL_EXIT_3')) {
        emit({ event: 'fatal', message: 'FATAL_EXIT_CANARY_33' });
        setTimeout(() => process.exit(3), 15);
        return;
    }
    if (firstPrompt.includes('CRASH_STDERR')) {
        process.stderr.write('STDERR_CRASH_CANARY_771\\n');
        if (firstPrompt.includes('WITH_FATAL')) {
            emit({ event: 'fatal', message: 'FATAL_SECRET_CANARY_99' });
        }
        setTimeout(() => process.exit(2), 15);
        return;
    }
    if (firstPrompt.includes('PARTIAL_CRASH')) {
        emit({ event: 'done', id: items[0].id, seconds: 0.01, jpeg: jpgB64, engine: 'FakePaint' });
        setTimeout(() => process.exit(1), 15);
        return;
    }

    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (i > 0) await new Promise(r => setTimeout(r, 25));
        if (it.id.startsWith('err-')) {
            emit({ event: 'error', id: it.id, message: 'ITEM_ERR_CANARY_' + it.id });
        } else if (it.id.startsWith('baddone-')) {
            emit({ event: 'done', id: it.id, seconds: 0.01 });
        } else {
            emit({ event: 'done', id: it.id, seconds: 0.01, jpeg: jpgB64, engine: 'FakePaint' });
        }
    }
    if (isDaemon) {
        emit({ event: 'finished', seconds: 0.02 });
    } else {
        process.exit(0);
    }
}

if (isDaemon) {
    emit({ event: 'ready' });
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const msg = JSON.parse(trimmed);
        if (msg.cmd === 'shutdown') {
            emit({ event: 'bye' });
            process.exit(0);
        }
        void runJob(msg);
    });
} else {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        void runJob(msg);
    });
}
`);

    const makeMockEngine = () => {
        let fgWaiters = false;
        let enqueues = 0;
        const rawErrors = [];
        const onEnqueueHooks = [];
        let chain = Promise.resolve();
        return {
            backend: 'koboldcpp',
            capabilities: { canUnload: true },
            door: { listening: true, recovery: null },
            hasForegroundWaiters: () => fgWaiters,
            setForegroundWaiters: (v) => { fgWaiters = Boolean(v); },
            get enqueues() { return enqueues; },
            rawErrors,
            onNextEnqueue(fn) { onEnqueueHooks.push(fn); },
            cancelQueued: () => false,
            enqueueExclusive(task) {
                enqueues++;
                const idx = enqueues;
                const hook = onEnqueueHooks.shift();
                chain = chain.then(async () => {
                    hook?.(idx, task);
                    if (task.isCancelled?.()) {
                        task.onError?.(new Error('Cancelled'));
                        task.onFinished?.();
                        return;
                    }
                    try {
                        await task.work();
                    } catch (err) {
                        rawErrors.push(String(err?.message || err));
                        task.onError?.(err);
                    } finally {
                        task.onFinished?.();
                    }
                });
                return task;
            },
            async close() { await chain; },
        };
    };

    const waitEnded = async (painter, jid, user = 'u1') => {
        for (let i = 0; i < 200; i++) {
            const st = painter.status(jid, user);
            if (st?.endedAt) return st;
            await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Paint job ${jid} timed out`);
    };

    const waitPhase = async (painter, jid, phase, user = 'u1') => {
        for (let i = 0; i < 150; i++) {
            const st = painter.status(jid, user);
            if (st?.phase === phase || st?.endedAt) return st;
            await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Paint job ${jid} did not reach phase ${phase}`);
    };

    for (const mode of ['daemon', 'oneshot']) {
        const isDaemon = mode === 'daemon';
        const mockEngine = makeMockEngine();
        const painter = createPainter({
            engine: mockEngine,
            adminPassword: () => 'pw',
            provider: 'mflux',
            python: process.execPath,
            script: scriptPath,
            daemonScript: isDaemon,
            keepWarm: isDaemon,
            model: modelDir,
            log: () => {},
        });
        t.after(async () => { await painter.close(); });

        // (a) Between-item yield on done AND on error when engine.hasForegroundWaiters() is true + remaining-item requeue
        mockEngine.setForegroundWaiters(false);
        mockEngine.onNextEnqueue(() => {}); // chunk 1: ok-1 saves -> flips fgWaiters=true -> yields after ok-1
        mockEngine.onNextEnqueue(() => { mockEngine.setForegroundWaiters(true); }); // chunk 2: err-2 emits error -> yields again
        mockEngine.onNextEnqueue(() => { mockEngine.setForegroundWaiters(false); }); // chunk 3: baddone-3 + ok-4 finish
        const jYield = painter.start({
            user: 'u1',
            role: 'admin',
            avatar: 'Guide.png',
            chat: `YieldStory-${mode}`,
            items: [
                { id: 'ok-1', prompt: `Scene one ${mode}`, seed: 101 },
                { id: 'err-2', prompt: `Scene two ${mode}`, seed: 102 },
                { id: 'baddone-3', prompt: `Scene three ${mode}`, seed: 103 },
                { id: 'ok-4', prompt: `Scene four ${mode}`, seed: 104 },
            ],
            save: (name) => {
                if (name.includes('-101.')) mockEngine.setForegroundWaiters(true);
                return `/user/images/Guide/${name}`;
            },
        });
        const stYield = await waitEnded(painter, jYield);
        assert.equal(stYield.phase, 'done', `${mode}: yielded batch must finish done`);
        assert.equal(mockEngine.enqueues, 3, `${mode}: must requeue remaining items across 3 chunks`);
        assert.deepEqual(stYield.results.map(r => r.id), ['ok-1', 'ok-4'], `${mode}: completed items preserved across yield`);
        assert.deepEqual(stYield.failed.map(f => f.id), ['err-2', 'baddone-3'], `${mode}: failed items preserved across yield`);
        assert.equal(stYield.failed[0].message, 'ITEM_ERR_CANARY_err-2');
        assert.equal(stYield.failed[1].message, 'The painter sent no picture');

        // (b) Try item error redaction
        const jTryErr = painter.start({
            user: 'u1',
            role: 'admin',
            avatar: 'Guide.png',
            chat: `TryErr-${mode}`,
            tryId: `try-item-err-${mode}`,
            items: [
                { id: 'err-secret', prompt: 'Private scene', seed: 201 },
                { id: 'ok-after', prompt: 'Private scene 2', seed: 202 },
            ],
            save: (name) => `/api/relay/memory/try-item-err-${mode}/${name}`,
        });
        const stTryErr = await waitEnded(painter, jTryErr);
        assert.equal(stTryErr.phase, 'done');
        assert.equal(stTryErr.failed.length, 1);
        assert.equal(stTryErr.failed[0].message, 'Painting failed.', `${mode}: Try item error must be redacted`);

        // (b2) Daemon fatal + finished (non-Try and Try)
        if (isDaemon) {
            const jFatal = painter.start({
                user: 'u1', role: 'admin', avatar: 'Guide.png', chat: 'FatalStory',
                items: [{ id: 'f1', prompt: 'FATAL_FINISHED', seed: 210 }],
                save: (name) => `/user/images/Guide/${name}`,
            });
            const stFatal = await waitEnded(painter, jFatal);
            assert.equal(stFatal.phase, 'failed');
            assert.equal(stFatal.error, 'FATAL_CANARY_8821');

            const jFatalTry = painter.start({
                user: 'u1', role: 'admin', avatar: 'Guide.png', chat: 'FatalTry', tryId: 'try-fatal-1',
                items: [{ id: 'f2', prompt: 'FATAL_FINISHED', seed: 211 }],
                save: (name) => `/api/relay/memory/try-fatal-1/${name}`,
            });
            const stFatalTry = await waitEnded(painter, jFatalTry);
            assert.equal(stFatalTry.phase, 'failed');
            assert.equal(stFatalTry.error, 'Painting failed.');
        }

        // (b3) Fatal event followed by abnormal non-zero exit code (3)
        const errLenBeforeFatalExit = mockEngine.rawErrors.length;
        const jFatalExit = painter.start({
            user: 'u1', role: 'admin', avatar: 'Guide.png', chat: `FatalExit-${mode}`,
            items: [{ id: 'fe1', prompt: `FATAL_EXIT_3 ${mode}`, seed: 220 }],
            save: (name) => `/user/images/Guide/${name}`,
        });
        const stFatalExit = await waitEnded(painter, jFatalExit);
        assert.equal(stFatalExit.phase, 'failed');
        assert.equal(mockEngine.rawErrors[errLenBeforeFatalExit], 'The painter stopped (3): FATAL_EXIT_CANARY_33');
        assert.equal(stFatalExit.error, 'The painter stopped (3): FATAL_EXIT_CANARY_33');

        // (b4) Non-Try abnormal exit code (2) surfaces stderr tail
        const errLenBeforeCrash = mockEngine.rawErrors.length;
        const jCrash = painter.start({
            user: 'u1', role: 'admin', avatar: 'Guide.png', chat: `Crash-${mode}`,
            items: [{ id: 'c1', prompt: `CRASH_STDERR non-try-${mode}`, seed: 230 }],
            save: (name) => `/user/images/Guide/${name}`,
        });
        const stCrash = await waitEnded(painter, jCrash);
        assert.equal(stCrash.phase, 'failed');
        assert.equal(mockEngine.rawErrors[errLenBeforeCrash], 'The painter stopped (2): STDERR_CRASH_CANARY_771');
        assert.equal(stCrash.error, 'The painter stopped (2): STDERR_CRASH_CANARY_771');

        // (c) Try privacy invariant: abnormal exit redacts raw error to 'no details', public status to 'Painting failed.', and one-shot uses stderr: 'ignore'
        const errLenBeforeTryCrash = mockEngine.rawErrors.length;
        const jTryCrash = painter.start({
            user: 'u1', role: 'admin', avatar: 'Guide.png', chat: `TryCrash-${mode}`, tryId: `try-crash-${mode}`,
            items: [{ id: 'tc1', prompt: `CRASH_STDERR WITH_FATAL try-${mode}`, seed: 231 }],
            save: (name) => `/api/relay/memory/try-crash-${mode}/${name}`,
        });
        const stTryCrash = await waitEnded(painter, jTryCrash);
        assert.equal(stTryCrash.phase, 'failed');
        assert.equal(
            mockEngine.rawErrors[errLenBeforeTryCrash],
            'The painter stopped (2): no details',
            `${mode}: Try crash must redact internal error detail to 'no details'`,
        );
        assert.equal(stTryCrash.error, 'Painting failed.', `${mode}: Try crash public error must be scrubbed`);
        assert.equal(stTryCrash.error.includes('STDERR_CRASH_CANARY'), false);
        assert.equal(stTryCrash.error.includes('FATAL_SECRET_CANARY'), false);

        // (b5) Partial result before abnormal exit still finishes done with produced image
        const jPartial = painter.start({
            user: 'u1', role: 'admin', avatar: 'Guide.png', chat: `Partial-${mode}`,
            items: [
                { id: 'pc1', prompt: `PARTIAL_CRASH ${mode}`, seed: 240 },
                { id: 'pc2', prompt: `Never reached ${mode}`, seed: 241 },
            ],
            save: (name) => `/user/images/Guide/${name}`,
        });
        const stPartial = await waitEnded(painter, jPartial);
        assert.equal(stPartial.phase, 'done');
        assert.equal(stPartial.results.length, 1);

        // (b6) Mid-flight cancel cleanly transitions to Cancelled
        const jCancel = painter.start({
            user: 'u1', role: 'admin', avatar: 'Guide.png', chat: `Cancel-${mode}`,
            items: [{ id: 'cn1', prompt: `HANG_FOREVER cancel-${mode}`, seed: 250 }],
            save: (name) => `/user/images/Guide/${name}`,
        });
        await waitPhase(painter, jCancel, 'painting');
        assert.equal(painter.cancel(jCancel, 'u1'), true);
        const stCancel = await waitEnded(painter, jCancel);
        assert.equal(stCancel.phase, 'failed');
        assert.equal(stCancel.error, 'Cancelled');
    }

    // Verify one-shot stderr: 'ignore' on Try vs 'pipe' on non-Try (POSIX /dev/null is char device)
    const probes = fs.readFileSync(probeLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    if (process.platform !== 'win32') {
        const oneShotNonTry = probes.find(p => !p.daemon && p.firstPrompt.includes('CRASH_STDERR non-try-oneshot'));
        const oneShotTry = probes.find(p => !p.daemon && p.firstPrompt.includes('CRASH_STDERR WITH_FATAL try-oneshot'));
        assert.ok(oneShotNonTry, 'expected non-Try one-shot probe record');
        assert.ok(oneShotTry, 'expected Try one-shot probe record');
        assert.equal(oneShotNonTry.stderrCharDev, false, 'non-Try one-shot painter must pipe stderr');
        assert.equal(oneShotTry.stderrCharDev, true, 'Try one-shot painter must spawn with stderr: ignore');
    }

    // Run daemon and one-shot timeout paths in parallel (1s floor -> ~1s wall time total)
    await Promise.all(['daemon', 'oneshot'].map(async (mode) => {
        const isDaemon = mode === 'daemon';
        const mockEngine = makeMockEngine();
        const tp = createPainter({
            engine: mockEngine,
            adminPassword: () => 'pw',
            provider: 'mflux',
            python: process.execPath,
            script: scriptPath,
            daemonScript: isDaemon,
            keepWarm: isDaemon,
            model: modelDir,
            timing: { base: 0, perItem: 0 },
            log: () => {},
        });
        t.after(async () => { await tp.close(); });
        const jTo = tp.start({
            user: 'u1', role: 'admin', avatar: 'Guide.png', chat: `Timeout-${mode}`,
            items: [{ id: 'to1', prompt: `HANG_FOREVER timeout-${mode}`, seed: 260 }],
            save: (name) => `/user/images/Guide/${name}`,
        });
        const stTo = await waitEnded(tp, jTo);
        assert.equal(stTo.phase, 'failed');
        assert.equal(stTo.error, 'Painting took too long');
    }));
});

test('Turn Relay & Engine: /predict adopt hit & hash-miss discard, 202 queued abort + error terminal state, and runExclusiveBatch cancelled middle + FG yield + warm-standby wake', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { Readable } = await import('node:stream');
    const express = (await import('express')).default;
    const { createTurnRelay } = await import('../server/relay/turns.mjs');
    const { createEngine } = await import('../server/relay/engine.mjs');

    // 1. Speculative /predict -> /start adoption hit, hash-miss discard, /predict/cancel, and 202 queued abort + error terminal states
    let completeCalls = 0;
    let abortCalls = 0;
    let nextCompleteMode = 'normal';
    let predDoneResolve = null;
    let predDone = Promise.resolve();
    let predAdmitResolve = null;
    let predAdmitted = Promise.resolve();
    let predMissChunk = null;
    let releaseQueueErr = null;
    let relay = null;
    const audioAheadCalls = [];

    const mockEngine = {
        backend: 'koboldcpp',
        isRemote: false,
        door: { listening: true },
        async complete({ body, idleKey, signal, onQueued, onAdmitted }) {
            completeCalls++;
            if (idleKey) {
                const admitted = relay.admitPrediction(idleKey);
                assert.equal(admitted, true, `prediction ${idleKey} must be admitted`);
                onAdmitted?.();
                if (nextCompleteMode === 'pred-hit') {
                    const stream = new EventEmitter();
                    setImmediate(() => {
                        stream.emit('data', Buffer.from('data: {"choices":[{"text":"Speculative harbour reply."}]}\n\ndata: [DONE]\n\n'));
                        stream.emit('end');
                        predDoneResolve?.();
                    });
                    return { ok: true, status: 200, statusText: 'OK', body: stream };
                }
                if (nextCompleteMode === 'pred-open') {
                    const stream = new EventEmitter();
                    predMissChunk = Buffer.from('data: {"choices":[{"text":"STALE_PRED_CHUNK"}]}\n\n');
                    signal.addEventListener('abort', () => {
                        stream.emit('close');
                    }, { once: true });
                    setImmediate(() => {
                        stream.emit('data', predMissChunk);
                        predAdmitResolve?.();
                    });
                    return { ok: true, status: 200, statusText: 'OK', body: stream };
                }
            }
            if (nextCompleteMode === 'queue-abort') {
                onQueued?.();
                await new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('Aborted in queue')), { once: true });
                });
            }
            if (nextCompleteMode === 'queue-503') {
                onQueued?.();
                await new Promise(r => { releaseQueueErr = r; });
                onAdmitted?.();
                return {
                    ok: false,
                    status: 503,
                    statusText: 'Service Unavailable',
                    text: async () => JSON.stringify({ error: 'GPU overloaded' }),
                };
            }
            if (nextCompleteMode === 'queue-throw') {
                onQueued?.();
                await new Promise(r => { releaseQueueErr = r; });
                onAdmitted?.();
                throw new Error('Socket reset after queue');
            }
            onAdmitted?.();
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                body: Readable.from([Buffer.from(`data: {"choices":[{"text":"Fresh reply for ${String(body.prompt || '').slice(0, 20)}"}]}\n\ndata: [DONE]\n\n`)]),
            };
        },
        async abort() {
            abortCalls++;
            return { ok: true, status: 200 };
        },
    };

    relay = createTurnRelay({
        engine: mockEngine,
        userKey: () => 'u1',
        memory: createMemoryStore(),
        canPredict: () => true,
        audioAhead: async (turn, chunks) => {
            audioAheadCalls.push({ id: turn.id, mode: turn.mode, complete: Boolean(chunks) });
        },
    });
    t.after(() => relay.shutdown());

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { profile: { handle: 'u1', role: 'admin' } }; next(); });
    const router = express.Router();
    relay.registerRoutes(router);
    app.use(router);
    const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }));
    const base = `http://127.0.0.1:${srv.address().port}`;

    // 1a. Complete + ack prior turn so it is eligible as /predict `after`
    const priorRes = await fetch(`${base}/start?id=priorJob01&avatar=Guide.png&chat=StoryP&type=normal&len=2&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Prior turn prompt' }),
    });
    assert.equal(priorRes.status, 200);
    const priorText = await priorRes.text();
    const ackPrior = await fetch(`${base}/ack?id=priorJob01&received=${Buffer.byteLength(priorText)}`, { method: 'POST' });
    assert.equal((await ackPrior.json()).delivered, true);

    // 1b. /predict starts speculative job, second /predict on same prior returns 409, then /start adopts HIT
    nextCompleteMode = 'pred-hit';
    predDone = new Promise(r => { predDoneResolve = r; });
    const predPrompt = 'Continue harbour scene.';
    const predRes1 = await fetch(`${base}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            key: 'predHit01',
            after: 'priorJob01',
            avatar: 'Guide.png',
            chat: 'StoryP',
            len: 3,
            type: 'normal',
            device: 'dev1',
            audio: 'full',
            data: { api_type: 'koboldcpp', stream: true, prompt: predPrompt },
        }),
    });
    assert.equal(predRes1.status, 202);
    const dupPred = await fetch(`${base}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            key: 'predDup01',
            after: 'priorJob01',
            avatar: 'Guide.png',
            chat: 'StoryP',
            len: 3,
            type: 'normal',
            device: 'dev1',
            data: { api_type: 'koboldcpp', stream: true, prompt: predPrompt },
        }),
    });
    assert.equal(dupPred.status, 409, 'second /predict on an already-offered prior turn must return 409');
    await predDone;
    await new Promise(r => setTimeout(r, 15));

    const callsBeforeAdopt = completeCalls;
    const adoptRes = await fetch(`${base}/start?id=adoptHit01&avatar=Guide.png&chat=StoryP&type=normal&len=3&device=dev1`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Depart-Prediction': 'predHit01',
            'X-Depart-Read': 'full',
        },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: predPrompt }),
    });
    assert.equal(adoptRes.status, 200);
    assert.equal(adoptRes.headers.get('x-depart-prepared'), '1', 'matching /start must adopt speculative prediction');
    const adoptText = await adoptRes.text();
    assert.match(adoptText, /Speculative harbour reply\./);
    assert.equal(completeCalls, callsBeforeAdopt, 'adopted prediction must not re-invoke engine.complete');
    assert.ok(audioAheadCalls.length >= 1);

    // Ack adopted turn so it becomes eligible for the hash-miss prediction
    const ackAdopt = await fetch(`${base}/ack?id=adoptHit01&received=${Buffer.byteLength(adoptText)}`, { method: 'POST' });
    assert.equal((await ackAdopt.json()).delivered, true);

    // 1c. /predict followed by /start with DIFFERENT prompt -> hash-miss discards and wipes prediction
    nextCompleteMode = 'pred-open';
    predAdmitted = new Promise(r => { predAdmitResolve = r; });
    const predRes2 = await fetch(`${base}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            key: 'predMiss01',
            after: 'adoptHit01',
            avatar: 'Guide.png',
            chat: 'StoryP',
            len: 4,
            type: 'normal',
            device: 'dev1',
            audio: 'full',
            data: { api_type: 'koboldcpp', stream: true, prompt: 'Speculative prompt X' },
        }),
    });
    assert.equal(predRes2.status, 202);
    await predAdmitted;
    await new Promise(r => setTimeout(r, 15));

    nextCompleteMode = 'normal';
    const abortsBeforeMiss = abortCalls;
    const missRes = await fetch(`${base}/start?id=missTurn01&avatar=Guide.png&chat=StoryP&type=normal&len=4&device=dev1`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Depart-Prediction': 'predMiss01',
            'X-Depart-Read': 'dialogue',
        },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Different actual prompt Y' }),
    });
    assert.equal(missRes.status, 200);
    assert.equal(missRes.headers.get('x-depart-prepared'), null, 'hash-miss /start must NOT set X-Depart-Prepared');
    const missText = await missRes.text();
    assert.match(missText, /Fresh reply for Different actual pro/);
    assert.ok(abortCalls > abortsBeforeMiss, 'hash-miss must cancel running stale prediction');
    assert.equal(predMissChunk.every(b => b === 0), true, 'discarded prediction chunk buffer must be wiped');

    // 1d. /predict/cancel stops an active prediction cleanly; duplicate /start on known done job replays it;
    // adopted prediction with mismatched audio mode cancels prediction audio; remote direct-prompt guards (turns.mjs:358-377, 404-405, 431)
    const knownReplay = await fetch(`${base}/start?id=adoptHit01&avatar=Guide.png&chat=StoryP&type=normal&len=3&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: predPrompt }),
    });
    assert.equal(knownReplay.status, 200);
    assert.equal(knownReplay.headers.get('x-relay-job'), 'adoptHit01');
    await knownReplay.text();

    await fetch(`${base}/ack?id=missTurn01&received=${Buffer.byteLength(missText)}`, { method: 'POST' });
    nextCompleteMode = 'pred-hit';
    predDone = new Promise(r => { predDoneResolve = r; });
    const predAudioMismatch = await fetch(`${base}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            key: 'predAud01',
            after: 'missTurn01',
            avatar: 'Guide.png',
            chat: 'StoryP',
            len: 5,
            type: 'normal',
            device: 'dev1',
            audio: 'full',
            data: { api_type: 'koboldcpp', stream: true, prompt: 'Audio mismatch prompt' },
        }),
    });
    assert.equal(predAudioMismatch.status, 202);
    await predDone;
    await new Promise(r => setTimeout(r, 15));
    const adoptNoAudio = await fetch(`${base}/start?id=adoptAud01&avatar=Guide.png&chat=StoryP&type=normal&len=5&device=dev1`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Depart-Prediction': 'predAud01',
            'X-Depart-Read': 'off',
        },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Audio mismatch prompt' }),
    });
    assert.equal(adoptNoAudio.status, 200);
    assert.equal(adoptNoAudio.headers.get('x-depart-prepared'), '1');
    const adoptNoAudioText = await adoptNoAudio.text();
    await fetch(`${base}/ack?id=adoptAud01&received=${Buffer.byteLength(adoptNoAudioText)}`, { method: 'POST' });

    nextCompleteMode = 'pred-open';
    predAdmitted = new Promise(r => { predAdmitResolve = r; });
    const predRes3 = await fetch(`${base}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            key: 'predCan01',
            after: 'adoptAud01',
            avatar: 'Guide.png',
            chat: 'StoryP',
            len: 6,
            type: 'normal',
            device: 'dev1',
            data: { api_type: 'koboldcpp', stream: true, prompt: 'To be cancelled' },
        }),
    });
    assert.equal(predRes3.status, 202);
    await predAdmitted;
    const cancelPredRes = await fetch(`${base}/predict/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'predCan01', after: 'adoptAud01', device: 'dev1' }),
    });
    assert.equal(cancelPredRes.status, 204);

    // Local route rejects remote-api payload with 410 prompt_expired
    const localRejectRemote = await fetch(`${base}/start?id=locRej01&avatar=Guide.png&chat=StoryP&type=normal&len=7&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'remote-api', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(localRejectRemote.status, 410);
    assert.equal((await localRejectRemote.json()).code, 'prompt_expired');

    // Remote route without promptToken: 410 wrong api_type, 400 missing messages, 413 >2 MiB, and max_tokens clamp
    const seenRemoteBodies = [];
    const remoteRelay = createTurnRelay({
        llm: {
            routeEpoch: 1,
            resolve: () => ({
                ok: true,
                mode: 'api',
                isRemote: true,
                model: 'test-remote-model',
                routeEpoch: 1,
                engine: {
                    isRemote: true,
                    async complete({ body }) {
                        seenRemoteBodies.push(body);
                        return {
                            ok: true,
                            status: 200,
                            statusText: 'OK',
                            body: Readable.from([Buffer.from('data: {"choices":[{"text":"Remote ok."}]}\n\ndata: [DONE]\n\n')]),
                        };
                    },
                },
            }),
        },
        userKey: () => 'u1',
        memory: createMemoryStore(),
    });
    t.after(() => remoteRelay.shutdown());
    const remApp = express();
    remApp.use(express.json({ limit: '5mb' }));
    remApp.use((req, _res, next) => { req.user = { profile: { handle: 'u1', role: 'member' } }; next(); });
    const remRouter = express.Router();
    remoteRelay.registerRoutes(remRouter);
    remApp.use(remRouter);
    const remSrv = await new Promise(r => { const s = remApp.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => new Promise(r => { remSrv.closeAllConnections?.(); remSrv.close(() => r()); }));
    const remBase = `http://127.0.0.1:${remSrv.address().port}`;

    const remWrongType = await fetch(`${remBase}/start?id=remBadT1&avatar=Guide.png&chat=StoryR`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'wrong' }),
    });
    assert.equal(remWrongType.status, 410);
    assert.equal((await remWrongType.json()).code, 'prompt_expired');

    const remNoMsgs = await fetch(`${remBase}/start?id=remNoM01&avatar=Guide.png&chat=StoryR`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'remote-api', stream: true }),
    });
    assert.equal(remNoMsgs.status, 400);

    const remHuge = await fetch(`${remBase}/start?id=remBig01&avatar=Guide.png&chat=StoryR`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'remote-api', stream: true, messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024 + 64) }] }),
    });
    assert.equal(remHuge.status, 413);

    const remClamp = await fetch(`${remBase}/start?id=remOk001&avatar=Guide.png&chat=StoryR`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'remote-api', stream: true, max_tokens: 99999, messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(remClamp.status, 200);
    await remClamp.text();
    assert.equal(seenRemoteBodies[0].max_tokens, 4096, 'member direct remote turn must clamp max_tokens to 4096');
    assert.equal(seenRemoteBodies[0].model, 'test-remote-model');

    // 2a. 202 queued turn abort
    nextCompleteMode = 'queue-abort';
    const abortsBeforeQueued = abortCalls;
    const qAbortStart = await fetch(`${base}/start?id=qAbort01&avatar=Guide.png&chat=StoryQ&type=normal&len=1&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Queued abort turn' }),
    });
    assert.equal(qAbortStart.status, 202);
    assert.equal(qAbortStart.headers.get('x-relay-job'), 'qAbort01');
    const qAbortJson = await qAbortStart.json();
    assert.equal(qAbortJson.state, 'queued');
    assert.equal(qAbortJson.bytes, 0);

    // Duplicate /start while still queued returns 202 Accepted again
    const qAbortDup = await fetch(`${base}/start?id=qAbort01&avatar=Guide.png&chat=StoryQ&type=normal&len=1&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Queued abort turn' }),
    });
    assert.equal(qAbortDup.status, 202);
    assert.equal((await qAbortDup.json()).state, 'queued');

    const abortQueuedRes = await fetch(`${base}/abort?id=qAbort01`, { method: 'POST' });
    assert.equal(abortQueuedRes.status, 200);
    const abortedQueued = await abortQueuedRes.json();
    assert.equal(abortedQueued.state, 'aborted');
    assert.equal(abortedQueued.delivered, true);
    assert.equal(abortCalls, abortsBeforeQueued, 'aborting a queued-not-admitted turn must not call upstream abortModel');

    // 2b. 202 queued turn -> upstream 503 error terminal state
    nextCompleteMode = 'queue-503';
    const q503Start = await fetch(`${base}/start?id=qErr503&avatar=Guide.png&chat=StoryQ&type=normal&len=2&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Queued 503 turn' }),
    });
    assert.equal(q503Start.status, 202);
    assert.equal((await q503Start.json()).state, 'queued');
    releaseQueueErr();
    let st503 = null;
    for (let i = 0; i < 60; i++) {
        st503 = await (await fetch(`${base}/status?id=qErr503`)).json();
        if (st503.state !== 'queued' && st503.state !== 'running') break;
        await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(st503.state, 'error');
    assert.equal(st503.status, 503);
    assert.equal(st503.error, 'GPU overloaded');
    const q503Stream = await fetch(`${base}/stream?id=qErr503`);
    assert.equal(q503Stream.status, 503);
    assert.equal(await q503Stream.text(), 'GPU overloaded');
    const q503Dup = await fetch(`${base}/start?id=qErr503&avatar=Guide.png&chat=StoryQ&type=normal&len=2&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Queued 503 turn' }),
    });
    assert.equal(q503Dup.status, 503);

    // 2c. 202 queued turn -> thrown upstream error terminal state
    nextCompleteMode = 'queue-throw';
    const qThrowStart = await fetch(`${base}/start?id=qErrThrow&avatar=Guide.png&chat=StoryQ&type=normal&len=3&device=dev1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_type: 'koboldcpp', stream: true, prompt: 'Queued throw turn' }),
    });
    assert.equal(qThrowStart.status, 202);
    assert.equal((await qThrowStart.json()).state, 'queued');
    releaseQueueErr();
    let stThrow = null;
    for (let i = 0; i < 60; i++) {
        stThrow = await (await fetch(`${base}/status?id=qErrThrow`)).json();
        if (stThrow.state !== 'queued' && stThrow.state !== 'running') break;
        await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(stThrow.state, 'error');
    assert.equal(stThrow.status, 502);
    assert.equal(stThrow.error, 'Socket reset after queue');

    // 3. Multi-item runExclusiveBatch: thrown item, cancelled middle item, foreground yield, and warm-standby synchronous wake
    const timeline = [];
    let loadedModel = 'koboldcpp/Batch-Model';
    let unloadCalls = 0;
    let restoreCalls = 0;
    const mockKcpp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* empty */ }
            const sendJson = (obj) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            if (req.url === '/api/v1/model') return sendJson({ result: loadedModel });
            if (req.url === '/api/extra/perf') return sendJson({ idle: true, queue: 0, total_gens: 1, quiet: true });
            if (req.url === '/api/admin/reload_config') {
                if (body.filename === 'unload_model') {
                    unloadCalls++;
                    loadedModel = 'koboldcpp/Inactive';
                    timeline.push('kcpp:unload');
                } else {
                    restoreCalls++;
                    loadedModel = 'koboldcpp/Batch-Model';
                    timeline.push('kcpp:restore');
                }
                return sendJson({ success: true });
            }
            if (req.url === '/v1/completions') {
                timeline.push('fg:complete');
                return sendJson({ choices: [{ text: 'Foreground turn reply.' }] });
            }
            sendJson({ ok: true });
        });
    });
    await new Promise(r => mockKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { mockKcpp.closeAllConnections?.(); mockKcpp.close(() => r()); }));

    const engine = createEngine({
        kcppPort: mockKcpp.address().port,
        adminPassword: () => 'pw',
        memory: async () => 32,
        protectTries: false,
        log: () => {},
        timing: { unload: 2000, load: 2000, holdMax: 5000, settle: 5, poll: 15 },
    });
    await engine.listen();
    t.after(() => engine.close());

    // 3a. Multi-item batch: t1 throws, t2 cancelled middle item, t3 yields to foreground LLM turn before t4 runs
    let t4Done;
    const t4Finished = new Promise(r => { t4Done = r; });
    let fgTurnPromise = null;
    engine.enqueueExclusive({
        user: 'u1',
        isCancelled: () => false,
        work: async () => { timeline.push('t1:work'); throw new Error('boom-t1'); },
        onError: (e) => timeline.push(`t1:err:${e.message}`),
        onFinished: () => timeline.push('t1:done'),
    });
    engine.enqueueExclusive({
        user: 'u1',
        isCancelled: () => true,
        work: async () => { timeline.push('t2:work'); },
        onError: (e) => timeline.push(`t2:err:${e.message}`),
        onFinished: () => timeline.push('t2:done'),
    });
    engine.enqueueExclusive({
        user: 'u1',
        isCancelled: () => false,
        work: async () => {
            timeline.push('t3:work');
            fgTurnPromise = engine.complete({
                body: { prompt: 'Urgent foreground turn', max_tokens: 16, stream: false },
                ctx: { user: 'u2', avatar: 'Guide.png', chat: 'FgStory' },
            }).then(async (res) => {
                await res.text();
                return res;
            });
            await new Promise(r => setTimeout(r, 20));
            assert.equal(engine.hasForegroundWaiters(), true, 'foreground turn must be waiting while t3 finishes');
        },
        onError: (e) => timeline.push(`t3:err:${e.message}`),
        onFinished: () => timeline.push('t3:done'),
    });
    engine.enqueueExclusive({
        user: 'u1',
        isCancelled: () => false,
        work: async () => { timeline.push('t4:work'); },
        onError: (e) => timeline.push(`t4:err:${e.message}`),
        onFinished: () => { timeline.push('t4:done'); t4Done(); },
    });

    await t4Finished;
    const fgRes = await fgTurnPromise;
    assert.equal(fgRes.status, 200);
    assert.equal(timeline.includes('t2:work'), false, 'cancelled middle item must never execute work()');
    assert.ok(timeline.includes('t1:err:boom-t1'), 'thrown exclusive task error must invoke onError');
    assert.ok(timeline.includes('t2:err:Cancelled'), 'cancelled middle item must receive Cancelled error');
    assert.ok(timeline.indexOf('t3:work') < timeline.indexOf('fg:complete'), 'foreground turn runs after t3 yields');
    assert.ok(timeline.indexOf('fg:complete') < timeline.indexOf('t4:work'), 'foreground turn completes before t4 resumes');
    assert.equal(unloadCalls, 2, 'yielded batch must unload once before yield and once for t4');
    assert.equal(restoreCalls, 2, 'yielded batch must restore for foreground turn and after t4');

    // 3b. Warm standby synchronous wake (engine.mjs:571-572) + cancelled item skip inside warm-standby resume loop
    let w3Done;
    const w3Finished = new Promise(r => { w3Done = r; });
    const unloadsBeforeWarm = unloadCalls;
    const restoresBeforeWarm = restoreCalls;
    engine.enqueueExclusive({
        user: 'u1',
        keepWarm: true,
        isCancelled: () => false,
        work: async () => { timeline.push('w1:work'); },
        onFinished: () => {
            timeline.push('w1:done');
            // Synchronously enqueue a cancelled item + live item during warm standby entry so queue.length > 0 wakes immediately
            engine.enqueueExclusive({
                user: 'u1',
                keepWarm: false,
                isCancelled: () => true,
                work: async () => { timeline.push('w2:work'); },
                onError: (e) => timeline.push(`w2:err:${e.message}`),
                onFinished: () => timeline.push('w2:done'),
            });
            engine.enqueueExclusive({
                user: 'u1',
                keepWarm: false,
                isCancelled: () => false,
                work: async () => { timeline.push('w3:work'); },
                onFinished: () => { timeline.push('w3:done'); w3Done(); },
            });
        },
    });
    await w3Finished;
    assert.equal(timeline.includes('w2:work'), false, 'cancelled warm-standby task must never execute work()');
    assert.ok(timeline.includes('w2:err:Cancelled'));
    assert.ok(timeline.includes('w3:work'));
    assert.equal(unloadCalls, unloadsBeforeWarm + 1, 'warm standby synchronous resume must reuse single unload cycle');
    assert.equal(restoreCalls, restoresBeforeWarm + 1);
});

test('Storage, Import & Sandboxed Media: forked import parentIntegrity backfill/conflict, Try 9-field parity + unavailable 503, /api/depart/helper redaction, staged-commit symlink-dir rejection, and /memory/:id/:name header parity', async (t) => {
    const express = (await import('express')).default;
    const { MEDIA_SANDBOX_CSP } = await import('../server/middleware/security.mjs');
    const { registerMemoryRoutes } = await import('../server/relay/memory-routes.mjs');

    let kcppMode = 'ok';
    const mockKcpp = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: 'koboldcpp/w0c-helper-model' }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: 1 }));
            }
            if (req.url === '/v1/completions') {
                if (kcppMode === '500') {
                    res.writeHead(500, { 'Content-Type': 'text/plain' });
                    return res.end('HELPER_UPSTREAM_CANARY_4412');
                }
                if (kcppMode === 'drop') {
                    return res.destroy();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: 'Helper ok.' }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { mockKcpp.closeAllConnections?.(); mockKcpp.close(() => r()); }));

    const tinyPngB64 = createTinyPng().toString('base64');
    let holdSdGate = null;
    let onSdRequest = null;
    const mockSd = http.createServer((req, res) => {
        req.resume();
        req.on('end', async () => {
            onSdRequest?.();
            onSdRequest = null;
            if (holdSdGate) {
                const g = holdSdGate;
                holdSdGate = null;
                await g;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ images: [tinyPngB64] }));
        });
    });
    await new Promise(r => mockSd.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { mockSd.closeAllConnections?.(); mockSd.close(() => r()); }));

    const { srv, base, tmp, postJson: post } = await startTestServer(t, {
        prefix: 'dep-w0c-media-',
        makeOptions: (dir) => ({
            dataRoot: path.join(dir, 'data'),
            modelsDir: path.join(dir, 'models'),
            kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: mockKcpp.address().port, protectTries: false },
            painter: { provider: 'sd-webui', endpoint: `http://127.0.0.1:${mockSd.address().port}`, unloadLlm: false },
        }),
    });

    await post('/api/characters/create', { name: 'Guide', description: 'Narrator.' });
    const saveParent = await post('/api/chats/save', {
        avatar_url: 'Guide.png',
        file_name: 'ImportParent',
        chat: [
            { chat_metadata: { integrity: 'imp-parent-uuid-77', depart: { title: 'Import Parent' } } },
            { is_user: false, mes: 'A stone lantern glows.' },
        ],
    });
    assert.equal(saveParent.status, 200);

    // 1. Import forked JSONL without parentIntegrity -> backfills parentIntegrity; Try-marked JSONL -> 409 StoryConflict
    const forkedJsonl = [
        JSON.stringify({
            chat_metadata: {
                integrity: 'imp-child-uuid-88',
                depart: { title: 'Imported Fork', forkOf: { chat: 'ImportParent', at: 0 } },
            },
        }),
        JSON.stringify({ is_user: false, mes: 'Imported branch prose.' }),
    ].join('\n');
    const impOk = await post('/api/import/story', {
        avatar_url: 'Guide.png',
        file_name: 'ImportedFork',
        content: forkedJsonl,
    });
    assert.equal(impOk.status, 200);
    const impLoaded = await post('/api/chats/get', { avatar_url: 'Guide.png', file_name: 'ImportedFork' });
    assert.equal(impLoaded.status, 200);
    assert.equal(
        impLoaded.data[0].chat_metadata.depart.forkOf.parentIntegrity,
        'imp-parent-uuid-77',
        'import-routes must backfill forkOf.parentIntegrity from StoryCatalog',
    );

    const tryConflictJsonl = [
        JSON.stringify({
            chat_metadata: {
                integrity: 'imp-try-bad',
                depart: { tryId: 'try-conflict-1', forkOf: { chat: 'ImportParent', temporary: true } },
            },
        }),
        JSON.stringify({ is_user: false, mes: 'Should never import.' }),
    ].join('\n');
    const impConflict = await post('/api/import/story', {
        avatar_url: 'Guide.png',
        file_name: 'ImportedTryBlocked',
        content: tryConflictJsonl,
    });
    assert.equal(impConflict.status, 409, 'importing Try-marked JSONL must return 409 StoryConflict');

    // 2. Try summary 9-field parity across /api/relay/memory/list and /api/stories + memory/create 503 no_engine
    await post('/api/books/edit', {
        name: 'ParitySharedBook',
        data: { entries: { 0: { uid: 0, comment: 'Warden', key: ['Warden'], content: 'Keeps the key.' } } },
    });
    const health = await (await fetch(`${base}/api/relay/health`)).json();
    const unsavedTryFile = `Depart Try ${crypto.randomUUID()}`;
    const savedTryFile = `Depart Try ${crypto.randomUUID()}`;
    const savedTryBook = `Chat Book ${savedTryFile}`;
    const tcUnsaved = await post('/api/relay/memory/create', {
        avatar: 'Guide.png',
        file: unsavedTryFile,
        parent: 'ImportParent',
        book: `Chat Book ${unsavedTryFile}`,
        character: 'Guide',
        isolated: true,
        protocol: health.version,
    });
    assert.equal(tcUnsaved.status, 200);

    const tcSaved = await post('/api/relay/memory/create', {
        avatar: 'Guide.png',
        file: savedTryFile,
        parent: 'ImportParent',
        book: savedTryBook,
        character: 'Guide',
        isolated: true,
        protocol: health.version,
    });
    assert.equal(tcSaved.status, 200);
    const tryId = tcSaved.data.id;

    const saveTryChat = await post('/api/relay/memory/chats/save', {
        avatar_url: 'Guide.png',
        file_name: savedTryFile,
        tryId,
        chat: [
            { chat_metadata: { integrity: 'try-parity-1', book: savedTryBook, depart: { title: 'Parity Try', tryId, forkOf: { chat: 'ImportParent', temporary: true } } } },
            { is_user: false, mes: 'Try branch text.' },
        ],
    });
    assert.equal(saveTryChat.status, 200);
    assert.equal((await post('/api/relay/memory/books/get', {
        name: 'ParitySharedBook', avatar: 'Guide.png', file: savedTryFile, tryId,
    })).status, 200);
    assert.equal((await post('/api/relay/memory/books/edit', {
        name: 'ParitySharedBook',
        avatar: 'Guide.png',
        file: savedTryFile,
        tryId,
        expected: 0,
        data: { entries: { 0: { uid: 0, comment: 'Warden', key: ['Warden'], content: 'Edited in Try.' } } },
    })).status, 200);

    const memList = await (await fetch(`${base}/api/relay/memory/list`)).json();
    const storiesLib = await (await fetch(`${base}/api/stories`)).json();
    assert.deepEqual(storiesLib.tries, memList, '/api/stories tries summary must match /api/relay/memory/list exactly');
    const expectedKeys = ['avatar', 'book', 'character', 'file', 'id', 'localOnly', 'parent', 'saved', 'shared'];
    assert.equal(memList.length, 2);
    for (const item of memList) {
        assert.deepEqual(Object.keys(item).sort(), expectedKeys, 'Try summary must contain exact 9 canonical fields');
    }
    const savedRow = memList.find(x => x.id === tryId);
    const unsavedRow = memList.find(x => x.id === tcUnsaved.data.id);
    assert.equal(savedRow.saved, true);
    assert.deepEqual(savedRow.shared, ['ParitySharedBook']);
    assert.equal(savedRow.parent, 'ImportParent');
    assert.equal(savedRow.book, savedTryBook);
    assert.equal(savedRow.character, 'Guide');
    assert.equal(savedRow.localOnly, Boolean(tcSaved.data.localOnly));
    assert.equal(unsavedRow.saved, false);
    assert.deepEqual(unsavedRow.shared, []);

    // Direct memory-routes test for llm.effectiveTryMode() === 'unavailable' -> 503 no_engine (memory-routes.mjs:185-189)
    const noEngineApp = express();
    noEngineApp.use(express.json());
    noEngineApp.use((req, _res, next) => {
        req.user = { profile: { handle: 'u1', role: 'admin' }, directories: srv.userDirs };
        next();
    });
    const noEngineRouter = express.Router();
    registerMemoryRoutes(noEngineRouter, {
        memory: createMemoryStore(),
        voices: null,
        llm: { effectiveTryMode: () => 'unavailable' },
        userKey: () => 'u1',
        matchesTry: () => true,
        staleTry: (res) => res.sendStatus(409),
        stopWorkFor: () => ({ replies: 0, painting: 0 }),
        picturesOnTheirWay: () => false,
        storyEvents: null,
        version: 5,
    });
    noEngineApp.use(noEngineRouter);
    const noEngSrv = await new Promise(r => { const s = noEngineApp.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => new Promise(r => { noEngSrv.closeAllConnections?.(); noEngSrv.close(() => r()); }));
    const unavailRes = await fetch(`http://127.0.0.1:${noEngSrv.address().port}/memory/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'NoEngTry', isolated: true, protocol: 5 }),
    });
    assert.equal(unavailRes.status, 503);
    assert.equal((await unavailRes.json()).code, 'no_engine');

    // 3. /api/depart/helper error redaction (prompt-routes.mjs:669-673 and catch 680-687)
    kcppMode = '500';
    const helperNonTry500 = await post('/api/depart/helper', {
        avatar: 'Guide.png',
        file: 'ImportParent',
        systemPrompt: 'Summarize.',
        prompt: 'What happened?',
    });
    assert.equal(helperNonTry500.status, 500);
    assert.match(String(helperNonTry500.data.error || ''), /HELPER_UPSTREAM_CANARY_4412/);

    const helperTry500 = await post('/api/depart/helper', {
        avatar: 'Guide.png',
        file: savedTryFile,
        tryId,
        systemPrompt: 'Summarize.',
        prompt: 'What happened?',
    });
    assert.equal(helperTry500.status, 500);
    assert.equal(helperTry500.data.error, 'Helper unavailable', 'Try /api/depart/helper must redact non-ok upstream error');
    assert.equal(String(helperTry500.data.error || '').includes('HELPER_UPSTREAM_CANARY_4412'), false);

    kcppMode = 'drop';
    const helperNonTryDrop = await post('/api/depart/helper', {
        avatar: 'Guide.png',
        file: 'ImportParent',
        systemPrompt: 'Summarize.',
        prompt: 'Drop socket.',
    });
    assert.equal(helperNonTryDrop.status, 502);
    assert.ok(String(helperNonTryDrop.data.error || '').length > 0);

    const helperTryDrop = await post('/api/depart/helper', {
        avatar: 'Guide.png',
        file: savedTryFile,
        tryId,
        systemPrompt: 'Summarize.',
        prompt: 'Drop socket.',
    });
    assert.equal(helperTryDrop.status, 502);
    assert.equal(helperTryDrop.data.error, 'Helper unavailable', 'Try /api/depart/helper must redact caught upstream error');
    kcppMode = 'ok';

    // 4. Non-ephemeral paint write + TOCTOU symlink-dir rejection & staged-commit symlink-dir rejection (paint-routes.mjs:384-392, 465-472)
    const outsideDir = path.join(tmp, 'outside-paint-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(srv.userDirs.userImages, { recursive: true });

    const waitPaintStatus = async (jobId) => {
        for (let i = 0; i < 100; i++) {
            const st = await (await fetch(`${base}/api/relay/paint/status?job=${encodeURIComponent(jobId)}`)).json();
            if (st?.endedAt) return st;
            await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Paint status timeout for ${jobId}`);
    };

    // 4a. Non-ephemeral happy path writes image to disk (paint-routes.mjs:384-392)
    const realPaintStart = await post('/api/relay/paint', {
        avatar: 'Guide.png',
        chat: 'ImportParent',
        character: 'DiskPaintChar',
        items: [{ id: 'dp1', prompt: 'Brass lantern', seed: 10 }],
    });
    assert.equal(realPaintStart.status, 200);
    const realPaintDone = await waitPaintStatus(realPaintStart.data.job);
    assert.equal(realPaintDone.phase, 'done');
    assert.equal(realPaintDone.results.length, 1);
    assert.match(realPaintDone.results[0].url, /^user\/images\/DiskPaintChar\//);
    const writtenRel = realPaintDone.results[0].url.slice('user/images/'.length);
    assert.equal(fs.existsSync(path.join(srv.userDirs.userImages, writtenRel)), true);

    // 4b. Non-ephemeral TOCTOU symlink-dir rejection inside save callback (paint-routes.mjs:386-388)
    if (process.platform !== 'win32') {
        let releaseSd;
        holdSdGate = new Promise(r => { releaseSd = r; });
        const sdArrived = new Promise(r => { onSdRequest = r; });
        const toctouStart = await post('/api/relay/paint', {
            avatar: 'Guide.png',
            chat: 'ImportParent',
            character: 'ToctouSymChar',
            items: [{ id: 'tp1', prompt: 'Symlink race', seed: 11 }],
        });
        assert.equal(toctouStart.status, 200);
        await sdArrived;
        const toctouLink = path.join(srv.userDirs.userImages, 'ToctouSymChar');
        fs.symlinkSync(outsideDir, toctouLink);
        releaseSd();
        const toctouDone = await waitPaintStatus(toctouStart.data.job);
        assert.equal(toctouDone.phase, 'failed');
        assert.match(String(toctouDone.error || ''), /Invalid image folder/i);
        assert.equal(fs.readdirSync(outsideDir).length, 0, 'TOCTOU symlink paint must write zero files outside');
        fs.unlinkSync(toctouLink);

        // 4c. Staged paint + staged GET header parity + staged-commit symlink-dir rejection (paint-routes.mjs:465-472)
        const stagedStart = await post('/api/relay/paint', {
            avatar: 'Guide.png',
            chat: 'ImportParent',
            character: 'StagedSymChar',
            ephemeral: true,
            items: [{ id: 'sp1', prompt: 'Staged portrait', seed: 12 }],
        });
        assert.equal(stagedStart.status, 200);
        const stagedDone = await waitPaintStatus(stagedStart.data.job);
        assert.equal(stagedDone.phase, 'done');
        const stagedUrl = stagedDone.results[0].url;
        assert.match(stagedUrl, /^api\/relay\/paint\/staged\//);

        const stagedGet = await fetch(`${base}/${stagedUrl}`);
        assert.equal(stagedGet.status, 200);
        assert.equal(stagedGet.headers.get('content-type'), 'image/png');
        assert.equal(stagedGet.headers.get('content-security-policy'), MEDIA_SANDBOX_CSP);
        assert.equal(stagedGet.headers.get('cache-control'), 'no-store');
        assert.equal(stagedGet.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(stagedGet.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(stagedGet.headers.get('etag'), null);

        const missingCommit = await post('/api/relay/paint/staged/commit', {
            keepUrls: ['api/relay/paint/staged/0123456789abcdef0123456789abcdef.png'],
        });
        assert.equal(missingCommit.status, 404, 'staged/commit must return 404 for unknown/expired staged picture');

        const stagedLink = path.join(srv.userDirs.userImages, 'StagedSymChar');
        fs.symlinkSync(outsideDir, stagedLink);
        const symCommit = await post('/api/relay/paint/staged/commit', { keepUrls: [stagedUrl] });
        assert.equal(symCommit.status, 400, 'staged/commit must reject symlinked character image folder');
        assert.equal(symCommit.data.error, 'Invalid image folder');
        assert.equal(fs.readdirSync(outsideDir).length, 0, 'rejected staged/commit must write zero files outside');

        fs.unlinkSync(stagedLink);
        const okCommit = await post('/api/relay/paint/staged/commit', { keepUrls: [stagedUrl] });
        assert.equal(okCommit.status, 200);
        assert.match(okCommit.data.committed[stagedUrl], /^user\/images\/StagedSymChar\//);
        const committedRel = okCommit.data.committed[stagedUrl].slice('user/images/'.length);
        assert.equal(fs.existsSync(path.join(srv.userDirs.userImages, committedRel)), true);
    }

    // 5. Exact sandboxed media header parity on /api/relay/memory/:id/:name across JPEG, PNG, WebP, and 404 (memory-routes.mjs:397-411)
    const relay = srv.getRelay();
    const heldTry = relay.memory.byId('default-user', tryId);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const pngBytes = createTinyPng();
    const webpBytes = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00\x00\x00\x00\x00', 'binary');
    for (const [name, bytes, expectedMime] of [
        ['pic.jpg', jpegBytes, 'image/jpeg'],
        ['pic.png', pngBytes, 'image/png'],
        ['pic.webp', webpBytes, 'image/webp'],
    ]) {
        const memUrl = relay.memory.putPicture('default-user', heldTry, name, bytes);
        const res = await fetch(`${base}/${memUrl}`);
        assert.equal(res.status, 200, `${name} must serve 200`);
        assert.equal(res.headers.get('content-type'), expectedMime, `${name} MIME must match magic bytes`);
        assert.equal(res.headers.get('content-security-policy'), MEDIA_SANDBOX_CSP, `${name} CSP must match MEDIA_SANDBOX_CSP`);
        assert.equal(res.headers.get('cache-control'), 'no-store', `${name} Cache-Control must be no-store`);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${name} X-Content-Type-Options must be nosniff`);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${name} Referrer-Policy must be no-referrer`);
        assert.equal(res.headers.get('etag'), null, `${name} must not emit ETag header`);
    }
    const missingMemPic = await fetch(`${base}/api/relay/memory/${tryId}/does-not-exist.jpg`);
    assert.equal(missingMemPic.status, 404);
});

test('B-STORY-2: fail-closed createAdminGuard across import-routes, relay/index, and relay/models when requireAdmin is omitted', async (t) => {
    const express = (await import('express')).default;
    const { createStorageRouter } = await import('../server/storage-routes.mjs');
    const { createRelay } = await import('../server/relay/index.mjs');
    const tenant = await import('../server/relay/tenant.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-bstory2-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Mount storage/import routes WITHOUT requireAdmin: must fail closed (403) unless req.user is an authenticated admin
    let addonFetchCalls = 0;
    const attachUserFromHeaders = (req, _res, next) => {
        const mode = req.headers['x-test-user'] || '';
        if (mode === 'member') {
            req.user = { profile: { handle: 'u-bob', role: 'member' } };
        } else if (mode === 'admin-no-handle') {
            req.user = { profile: { handle: '', role: 'admin' } };
        } else if (mode === 'admin') {
            req.user = { profile: { handle: 'default-user', role: 'admin' } };
        }
        next();
    };

    const importApp = express();
    importApp.use(express.json());
    importApp.use(attachUserFromHeaders);
    importApp.use('/api', createStorageRouter({
        tokenizer: null,
        getRelay: () => null,
        projectRoot: tmp,
        addonFetch: async () => {
            addonFetchCalls++;
            return new Response('not found', { status: 404 });
        },
    }));
    const importSrv = await new Promise(r => { const s = importApp.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => new Promise(r => { importSrv.closeAllConnections?.(); importSrv.close(() => r()); }));
    const importBase = `http://127.0.0.1:${importSrv.address().port}`;

    for (const [label, hdrs] of [
        ['missing req.user', {}],
        ['member role', { 'x-test-user': 'member' }],
        ['admin with empty handle', { 'x-test-user': 'admin-no-handle' }],
    ]) {
        const instRes = await fetch(`${importBase}/api/addons/importers/install`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...hdrs },
            body: '{}',
        });
        assert.equal(instRes.status, 403, `POST /api/addons/importers/install (${label}) must fail closed with 403 when requireAdmin is omitted`);
        assert.match((await instRes.json()).error || '', /Admin permission/i);

        const delRes = await fetch(`${importBase}/api/addons/importers`, {
            method: 'DELETE',
            headers: hdrs,
        });
        assert.equal(delRes.status, 403, `DELETE /api/addons/importers (${label}) must fail closed with 403 when requireAdmin is omitted`);
        assert.match((await delRes.json()).error || '', /Admin permission/i);
    }
    assert.equal(addonFetchCalls, 0, 'rejected install calls must never invoke addonFetch');

    // Authenticated admin passes the fallback guard when requireAdmin is omitted
    const adminDelRes = await fetch(`${importBase}/api/addons/importers`, {
        method: 'DELETE',
        headers: { 'x-test-user': 'admin' },
    });
    assert.equal(adminDelRes.status, 200, 'DELETE /api/addons/importers must allow authenticated admin');
    assert.equal((await adminDelRes.json()).ok, true);

    // 2. Shared createAdminGuard helper exported from server/relay/tenant.mjs
    assert.equal(typeof tenant.createAdminGuard, 'function', 'server/relay/tenant.mjs must export createAdminGuard');
    const customGuard = (_req, _res, next) => next();
    assert.equal(tenant.createAdminGuard(customGuard), customGuard, 'createAdminGuard must pass through explicit requireAdmin');

    const fallbackGuard = tenant.createAdminGuard();
    const runGuard = (req) => {
        let nextCalled = false;
        let statusCode = 0;
        let payload = null;
        const headers = {};
        const res = {
            set(k, v) { headers[String(k).toLowerCase()] = v; return this; },
            status(code) { statusCode = code; return this; },
            json(body) { payload = body; return this; },
        };
        fallbackGuard(req, res, () => { nextCalled = true; });
        return { nextCalled, statusCode, payload, headers };
    };
    assert.equal(runGuard({}).statusCode, 403);
    assert.equal(runGuard({ user: { profile: { handle: 'u-bob', role: 'member' } } }).statusCode, 403);
    assert.equal(runGuard({ user: { profile: { handle: '', role: 'admin' } } }).statusCode, 403);
    assert.equal(runGuard({ user: { profile: { handle: 'default-user', role: 'admin' } } }).nextCalled, true);

    // 3. Relay routes (/remote-models, /routing, /models/switch) mounted WITHOUT requireAdmin share identical fail-closed behavior
    const relayApp = express();
    relayApp.use(express.json());
    relayApp.use(attachUserFromHeaders);
    const relayRouter = express.Router();
    const relay = await createRelay(relayRouter, {
        kcpp: { backend: 'none' },
        relay: { disableTidy: true },
        log: () => {},
    });
    t.after(() => relay.close());
    relayApp.use('/relay', relayRouter);
    const relaySrv = await new Promise(r => { const s = relayApp.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => new Promise(r => { relaySrv.closeAllConnections?.(); relaySrv.close(() => r()); }));
    const relayBase = `http://127.0.0.1:${relaySrv.address().port}`;

    for (const [method, pathname] of [['GET', '/relay/remote-models'], ['POST', '/relay/routing'], ['POST', '/relay/models/switch']]) {
        for (const hdrs of [{}, { 'x-test-user': 'member' }, { 'x-test-user': 'admin-no-handle' }]) {
            const res = await fetch(`${relayBase}${pathname}`, {
                method,
                headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...hdrs },
                ...(method === 'POST' ? { body: '{}' } : {}),
            });
            assert.equal(res.status, 403, `${method} ${pathname} must fail closed with 403 when requireAdmin is omitted`);
        }
        const adminRes = await fetch(`${relayBase}${pathname}`, {
            method,
            headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), 'x-test-user': 'admin' },
            ...(method === 'POST' ? { body: '{}' } : {}),
        });
        assert.notEqual(adminRes.status, 403, `${method} ${pathname} must allow authenticated admin through fallback guard`);
    }
});

test('Tier 1 Lane 2: Try warmDaemon bypass, cross-user daemon recycle, co-residency gate, narrowed T.settle, hasOtherTenantWaiter, painter.py keep() skip & web painter.js', async (t) => {
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { createKcppAdmin } = await import('../server/relay/kcpp-admin.mjs');
    const { createPainter } = await import('../server/relay/painter.mjs');
    const { createStore } = await import('../web/js/store.js');
    const { createPainterController } = await import('../web/js/painter.js');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-p1-painter-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Try warmDaemon bypass (isolated one-shot with stderr: 'ignore') + cross-user warmDaemon recycle + co-residency gate
    const probePath = path.join(tmp, 'probe.jsonl');
    const scriptPath = path.join(tmp, 'fake_p1_painter.mjs');
    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const probePath = ${JSON.stringify(probePath)};
const isDaemon = process.argv.includes('--daemon');
const jpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString('base64');

function emit(obj) {
    process.stdout.write(JSON.stringify(obj) + '\\n');
}

function handleJob(msg) {
    let stderrCharDev = false;
    try { stderrCharDev = fs.fstatSync(2).isCharacterDevice(); } catch { /* ignore */ }
    fs.appendFileSync(probePath, JSON.stringify({
        pid: process.pid,
        daemon: isDaemon,
        stderrCharDev,
        ids: (msg.items || []).map(x => x.id),
    }) + '\\n');
    emit({ event: 'loaded', seconds: 0.01 });
    for (const it of msg.items || []) {
        emit({ event: 'done', id: it.id, seconds: 0.01, jpeg: jpgB64, engine: 'FakeP1' });
    }
    emit({ event: 'finished', seconds: 0.02 });
}

if (isDaemon) {
    emit({ event: 'ready' });
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const msg = JSON.parse(trimmed);
        if (msg.cmd === 'shutdown') {
            emit({ event: 'bye' });
            process.exit(0);
        }
        handleJob(msg);
    });
} else {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => {
        handleJob(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        process.exit(0);
    });
}
`);

    let loadedModel = 'koboldcpp/Main-Story-Model';
    let unloadCalls = 0;
    let restoreCalls = 0;
    let availGB = 16;
    let holdCompletion = null;
    const mockKcpp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
            const sendJson = (obj) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            if (req.url === '/api/v1/model') return sendJson({ result: loadedModel });
            if (req.url === '/api/extra/perf') return sendJson({ idle: true, queue: 0, total_gens: 1, quiet: true });
            if (req.url === '/api/admin/reload_config') {
                if (body.filename === 'unload_model') {
                    unloadCalls++;
                    loadedModel = 'koboldcpp/Inactive';
                } else {
                    restoreCalls++;
                    loadedModel = 'koboldcpp/Main-Story-Model';
                }
                return sendJson({ success: true });
            }
            if (req.url === '/v1/completions') {
                if (holdCompletion) {
                    const p = holdCompletion;
                    holdCompletion = null;
                    await p;
                }
                return sendJson({ choices: [{ text: 'Story ok.' }] });
            }
            sendJson({ ok: true });
        });
    });
    await new Promise(r => mockKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { mockKcpp.closeAllConnections?.(); mockKcpp.close(() => r()); }));

    const engine = createEngine({
        backend: 'koboldcpp',
        kcppPort: mockKcpp.address().port,
        adminPassword: () => 'pw',
        protectTries: false,
        memory: async () => availGB,
        timing: { unload: 3000, load: 3000, holdMax: 5000, settle: 5, poll: 10 },
        log: () => {},
    });
    await engine.listen();
    t.after(() => engine.close());

    const unknownModelDir = path.join(tmp, 'unknown-model');
    fs.mkdirSync(unknownModelDir, { recursive: true });
    const painter = createPainter({
        engine,
        adminPassword: () => 'pw',
        provider: 'mflux',
        python: process.execPath,
        script: scriptPath,
        daemonScript: true,
        keepWarm: true,
        model: unknownModelDir,
        log: () => {},
    });
    t.after(() => painter.close());

    const waitEnded = async (jid, user) => {
        for (let i = 0; i < 200; i++) {
            const st = painter.status(jid, user);
            if (st?.endedAt) return st;
            await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Paint ${jid} timed out`);
    };
    const readProbes = () => fs.readFileSync(probePath, 'utf8').trim().split('\n').map(l => JSON.parse(l));

    // 1a. Cross-user warmDaemon recycle: u1 reuses daemon across 2 jobs; u2 recycles to a fresh daemon PID
    const u1a = painter.start({ user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S', items: [{ id: 'u1-a', prompt: 'One', seed: 1 }], save: n => `/user/images/A/${n}` });
    assert.equal((await waitEnded(u1a, 'u1')).phase, 'done');
    const u1b = painter.start({ user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S', items: [{ id: 'u1-b', prompt: 'Two', seed: 2 }], save: n => `/user/images/A/${n}` });
    assert.equal((await waitEnded(u1b, 'u1')).phase, 'done');
    const u2a = painter.start({ user: 'u2', role: 'admin', avatar: 'A.png', chat: 'S', items: [{ id: 'u2-a', prompt: 'Three', seed: 3 }], save: n => `/user/images/A/${n}` });
    assert.equal((await waitEnded(u2a, 'u2')).phase, 'done');

    const probesAfterUsers = readProbes();
    assert.equal(probesAfterUsers[0].daemon, true);
    assert.equal(probesAfterUsers[1].daemon, true);
    assert.equal(probesAfterUsers[1].pid, probesAfterUsers[0].pid, 'same user must reuse warm daemon');
    assert.equal(probesAfterUsers[2].daemon, true);
    assert.notEqual(probesAfterUsers[2].pid, probesAfterUsers[0].pid, 'different user must recycle warm daemon');

    // 1b. Try paint bypasses warmDaemon completely -> isolated one-shot child with stderr: 'ignore'
    const tryJob = painter.start({
        user: 'u2', role: 'admin', avatar: 'A.png', chat: 'Depart Try 1', tryId: 'try-iso-1',
        items: [{ id: 'try-1', prompt: 'Private scene', seed: 4 }],
        save: n => `/api/relay/memory/try-iso-1/${n}`,
    });
    assert.equal((await waitEnded(tryJob, 'u2')).phase, 'done');
    for (let i = 0; i < 80 && (engine.isWarmExclusive || painter.daemonActive || !engine.isLoaded(loadedModel)); i++) {
        await new Promise(r => setTimeout(r, 15));
    }
    const tryProbe = readProbes().at(-1);
    assert.equal(tryProbe.ids[0], 'try-1');
    assert.equal(tryProbe.daemon, false, 'Try paint must bypass warmDaemon and run one-shot');
    if (process.platform !== 'win32') {
        assert.equal(tryProbe.stderrCharDev, true, 'Try one-shot paint must spawn with stderr: ignore');
    }
    assert.equal(painter.daemonActive, false, 'warmDaemon must be stopped for Try paint');
    assert.equal(engine.isWarmExclusive, false, 'Try paint must not linger in warm standby');

    // 2. Co-residency gate: Z-Image-Turbo-4bit on 48 GB (16 GB free >= 7.5 + 4) -> 0 unloads/restores & immediate release
    const zSpec = { name: 'Z-Image-Turbo-4bit', path: '/fake/Z-Image-Turbo-4bit', kind: 'z-image-turbo', quantize: null };
    const qwenSpec = { name: 'Qwen-Image 2.1 Turbo', path: '/fake/qwen21', kind: 'qwen-image-2.1-turbo', quantize: 8 };
    const heavy8BitSpec = { name: 'Z-Image-Turbo-8bit', path: '/fake/Z-Image-Turbo-8bit', kind: 'z-image-turbo', quantize: 8 };
    const zOtherSpec = { name: 'Z-Image-4bit-Alt', path: '/fake/Z-Image-4bit-Alt', kind: 'z-image', quantize: 4 };

    const waitRestore = async (expectedRestores) => {
        painter.releaseWarm();
        for (let i = 0; i < 100 && (engine.isWarmExclusive || painter.daemonActive || restoreCalls < expectedRestores); i++) {
            await new Promise(r => setTimeout(r, 15));
        }
    };

    const unloads0 = unloadCalls;
    const restores0 = restoreCalls;
    availGB = 16;
    const zJob = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [{ id: 'co-z1', prompt: 'Co-resident shot', seed: 10, image_model: zSpec }],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(zJob, 'u1')).phase, 'done');
    assert.equal(unloadCalls, unloads0, 'Z-Image-Turbo-4bit with 16 GB free must skip KoboldCpp unload');
    assert.equal(restoreCalls, restores0, 'Co-resident paint must skip KoboldCpp restore');
    assert.equal(engine.isWarmExclusive, true, 'T1-5: Co-resident paint must stay in warm standby for consecutive paints');
    assert.equal(painter.daemonActive, true, 'T1-5: Co-resident paint must keep warmDaemon alive');
    const z1Pid = readProbes().at(-1).pid;

    // Second consecutive co-resident paint reuses the SAME warm daemon PID with 0 unloads and 0 restores
    const zJob2 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [{ id: 'co-z2', prompt: 'Co-resident shot 2', seed: 101, image_model: zSpec }],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(zJob2, 'u1')).phase, 'done');
    assert.equal(unloadCalls, unloads0, 'T1-5: second co-resident paint must still skip KoboldCpp unload');
    assert.equal(restoreCalls, restores0, 'T1-5: second co-resident paint must still skip KoboldCpp restore');
    assert.equal(readProbes().at(-1).pid, z1Pid, 'T1-5: consecutive co-resident paint must reuse same warm daemon PID');

    // Releasing co-resident warm standby stops daemon cleanly with 0 unloads and 0 restores
    painter.releaseWarm();
    for (let i = 0; i < 80 && (engine.isWarmExclusive || painter.daemonActive); i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(engine.isWarmExclusive, false, 'releaseWarm must release co-resident warm standby');
    assert.equal(painter.daemonActive, false, 'releaseWarm must stop warmDaemon cleanly');
    assert.equal(unloadCalls, unloads0);
    assert.equal(restoreCalls, restores0);

    // Re-enter co-resident standby, then transition directly into non-co-resident Qwen-Image-2.1 -> MUST recheck and unload!
    const zJob3 = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [{ id: 'co-z3', prompt: 'Co-resident before qwen', seed: 102, image_model: zSpec }],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(zJob3, 'u1')).phase, 'done');
    assert.equal(engine.isWarmExclusive, true);

    // Qwen-Image-2.1 -> fail-closed unload even when woken from co-resident warm standby with 16 GB free
    const qJob = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [{ id: 'un-q1', prompt: 'Qwen shot', seed: 11, image_model: qwenSpec }],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(qJob, 'u1')).phase, 'done');
    assert.equal(unloadCalls, unloads0 + 1, 'Qwen-Image-2.1 must unload KoboldCpp even after co-resident warm standby');
    await waitRestore(restores0 + 1);

    // 8-bit image model -> fail-closed unload even with 16 GB free
    const lJob = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [{ id: 'un-l1', prompt: 'Heavy 8-bit shot', seed: 12, image_model: heavy8BitSpec }],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(lJob, 'u1')).phase, 'done');
    assert.equal(unloadCalls, unloads0 + 2, '8-bit image models must always unload KoboldCpp');
    await waitRestore(restores0 + 2);

    // Multi-model batch -> fail-closed unload
    const mJob = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [
            { id: 'un-m1', prompt: 'One', seed: 13, image_model: zSpec },
            { id: 'un-m2', prompt: 'Two', seed: 14, image_model: zOtherSpec },
        ],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(mJob, 'u1')).phase, 'done');
    assert.equal(unloadCalls, unloads0 + 3, 'Multi-model batch must always unload KoboldCpp');
    await waitRestore(restores0 + 3);

    // Low RAM (10 GB < 7.5 + 4 = 11.5 GB) -> unload even for Z-Image-Turbo-4bit
    availGB = 10;
    const lowJob = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S',
        items: [{ id: 'un-low', prompt: 'Low RAM', seed: 15, image_model: zSpec }],
        save: n => `/user/images/A/${n}`,
    });
    assert.equal((await waitEnded(lowJob, 'u1')).phase, 'done');
    assert.equal(unloadCalls, unloads0 + 4, 'Low free RAM must unload KoboldCpp');
    await waitRestore(restores0 + 4);

    // Try with Z-Image-Turbo-4bit and 16 GB free -> still unloads (Try never co-resides!)
    availGB = 16;
    const zTryJob = painter.start({
        user: 'u1', role: 'admin', avatar: 'A.png', chat: 'Depart Try 2', tryId: 'try-z-2',
        items: [{ id: 'un-tryz', prompt: 'Try Z-Image', seed: 16, image_model: zSpec }],
        save: n => `/api/relay/memory/try-z-2/${n}`,
    });
    assert.equal((await waitEnded(zTryJob, 'u1')).phase, 'done');
    for (let i = 0; i < 80 && restoreCalls < restores0 + 5; i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(unloadCalls, unloads0 + 5, 'Try paint must always unload KoboldCpp');
    assert.equal(restoreCalls, restores0 + 5, 'Try paint must immediately restore KoboldCpp');

    // 3. Narrowed T.settle: 150ms on unload and verified-inactive restoreModel vs full T.settle on default A->B swap
    let fakeAdminModel = 'koboldcpp/Model-A';
    const admin = createKcppAdmin({
        requestJson: async (_ep, opts) => {
            fakeAdminModel = opts?.body?.filename === 'unload_model' ? 'koboldcpp/Inactive' : 'koboldcpp/Model-A';
            return { ok: true, json: { success: true } };
        },
        modelName: async () => fakeAdminModel,
        isLoaded: (name) => !!name && !/inactive/i.test(name),
        adminPassword: () => 'pw',
        memory: async () => 32,
        log: () => {},
        timing: { settle: 500, poll: 15, unload: 2000, load: 2000 },
    });
    await admin.reload('unload_model');
    const tUnload = Date.now();
    await admin.waitModel(false, 2000, { settleMs: 150 });
    const unloadMs = Date.now() - tUnload;
    assert.ok(unloadMs >= 130 && unloadMs < 400, `narrowed unload settle should be ~150ms (got ${unloadMs}ms)`);

    const tRestore = Date.now();
    assert.equal(await admin.restoreModel(), true);
    const restoreMs = Date.now() - tRestore;
    assert.ok(restoreMs >= 130 && restoreMs < 400, `restoreModel settle should be ~150ms (got ${restoreMs}ms)`);

    const tSwap = Date.now();
    await admin.waitModel(true, 2000);
    const swapMs = Date.now() - tSwap;
    assert.ok(swapMs >= 460, `default A->B swap settle must preserve full T.settle=500ms (got ${swapMs}ms)`);

    // 4. scheduler.hasOtherTenantWaiter(user)
    let releaseHold;
    holdCompletion = new Promise(r => { releaseHold = r; });
    const activeTurn = engine.complete({
        body: { prompt: 'Hold slot', max_tokens: 8, stream: false },
        ctx: { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S' },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(engine.hasOtherTenantWaiter('u1'), false);

    const sameUserCtrl = new AbortController();
    const sameUserQueued = engine.complete({
        body: { prompt: 'Same tenant', max_tokens: 8, stream: false },
        ctx: { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S' },
        signal: sameUserCtrl.signal,
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(engine.hasOtherTenantWaiter('u1'), false, 'same-tenant queued waiter must return false');
    assert.equal(engine.hasOtherTenantWaiter('u2'), true, 'different-tenant check must see u1 waiter');

    const otherUserCtrl = new AbortController();
    const otherUserQueued = engine.complete({
        body: { prompt: 'Other tenant', max_tokens: 8, stream: false },
        ctx: { user: 'u2', role: 'member', avatar: 'A.png', chat: 'S2' },
        signal: otherUserCtrl.signal,
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(engine.hasOtherTenantWaiter('u1'), true, 'queued u2 waiter must be detected for u1');

    otherUserCtrl.abort();
    await otherUserQueued;
    assert.equal(engine.hasOtherTenantWaiter('u1'), false, 'aborted other-tenant waiter must clear immediately');
    sameUserCtrl.abort();
    await sameUserQueued;
    releaseHold();
    await (await activeTurn).text();

    // 5. server/relay/painter.py keep() skips _pic decode unless item['_need_pic'] is truthy
    const painterPy = path.resolve(TESTS_DIR, '../server/relay/painter.py');
    const pyKeep = spawnSync('python3', ['-c', `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location('painter', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

opens = []
fake_pil = types.ModuleType('PIL')
class FakeDecoded:
    def load(self):
        opens.append('load')
class FakeImageMod:
    @staticmethod
    def open(bio):
        opens.append('open')
        return FakeDecoded()
fake_pil.Image = FakeImageMod
sys.modules['PIL'] = fake_pil

class FakeSrc:
    def convert(self, mode):
        return self
    def save(self, buf, fmt, **kw):
        buf.write(b'\\xff\\xd8\\xff\\xe0test\\xff\\xd9')

it_plain = {'_need_pic': False, '_pic': 'stale'}
mod.keep(it_plain, FakeSrc(), 90)
it_edit = {'_need_pic': True}
mod.keep(it_edit, FakeSrc(), 90)
print(json.dumps({
    'plain_has_jpeg': bool(it_plain.get('_jpeg')),
    'plain_has_pic': '_pic' in it_plain,
    'edit_has_pic': '_pic' in it_edit,
    'opens': opens,
}))
`, painterPy], { encoding: 'utf8', timeout: 10000 });
    assert.equal(pyKeep.status, 0, `painter.py keep() test failed: ${pyKeep.stderr}`);
    const pyKeepOut = JSON.parse(pyKeep.stdout.trim());
    assert.equal(pyKeepOut.plain_has_jpeg, true);
    assert.equal(pyKeepOut.plain_has_pic, false, 'keep() must skip _pic decode when no edit pass is needed');
    assert.equal(pyKeepOut.edit_has_pic, true, 'keep() must decode _pic when _need_pic is True');
    assert.deepEqual(pyKeepOut.opens, ['open', 'load'], 'PIL.Image.open must run only once for the edit item');

    // 6. web/js/painter.js: refreshImageModels dedup, checkPaintReady ping skip & progressive onItemDone
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'ProgressiveStory',
        character: { name: 'Narrator' },
        book: 'Chat Book ProgressiveStory',
        bookData: {
            entries: {
                0: {
                    uid: 0, comment: 'Mira', key: ['Mira'], depart_type: 'character',
                    depart_looks: 'copper curls',
                    depart_portrait: { url: 'user/images/Narrator/mira.jpg' },
                },
            },
        },
        lines: [{ chat_metadata: { depart: { title: 'ProgressiveStory', worldRules: { enabled: true, painter: { lorasFile: 'a.json' } } } } }],
    });
    let listCalls = 0;
    let pingCalls = 0;
    let pollStep = 0;
    let startedIds = [];
    const stagedHex = (n) => `api/relay/paint/staged/${String(n).padStart(32, '0')}.jpg`;
    const webPainter = createPainterController({
        store,
        api: {
            listImageModels: async () => {
                listCalls++;
                await new Promise(r => setTimeout(r, 15));
                return { standard: [{ id: 'qwen', kind: 'qwen-image-2.1-turbo', supportsRefs: true, maxRefs: 6 }], nsfw: [] };
            },
            paintPing: async () => {
                pingCalls++;
                await new Promise(r => setTimeout(r, 15));
                return { available: true, provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6, loraChars: [] };
            },
            paintStart: async (req) => {
                startedIds = req.items.map(x => x.id);
                pollStep = 0;
                return { job: 'prog-1' };
            },
            paintStatus: async () => {
                pollStep++;
                if (pollStep === 1) {
                    return {
                        phase: 'painting', done: 1, total: 2, etaSeconds: 10,
                        results: [{ id: startedIds[0], url: stagedHex(1), seed: 1 }],
                        failed: [],
                    };
                }
                return {
                    phase: 'done', endedAt: Date.now(), done: 2, total: 2, etaSeconds: 0,
                    results: [
                        { id: startedIds[0], url: stagedHex(1), seed: 1 },
                        { id: startedIds[1], url: stagedHex(2), seed: 2 },
                    ],
                    failed: [],
                };
            },
            paintCancel: async () => ({ ok: true, results: [] }),
        },
        toast: () => {},
        bannerEl: { hidden: true },
        bannerTextEl: { textContent: '' },
        persistStory: async () => ({ ok: true }),
        persistBook: async () => ({ ok: true }),
        persistSettings: async () => {},
        onRender: () => {},
        pollMs: 5,
    });

    // Concurrent refreshImageModels deduplicates to 1 listImageModels + 1 paintPing
    await Promise.all([webPainter.refreshImageModels(), webPainter.refreshImageModels()]);
    assert.equal(listCalls, 1, 'concurrent refreshImageModels must deduplicate listImageModels');
    assert.equal(pingCalls, 1, 'concurrent refreshImageModels must deduplicate paintPing');

    // Progressive onItemDone + checkPaintReady skip (lorasFile unchanged -> pingCalls stays 1!)
    const slots = webPainter.getExpressionSlots().slice(0, 2);
    const midPollSnapshots = [];
    await webPainter.paintMissingExpressions(0, slots, () => {
        midPollSnapshots.push({
            staged: Object.keys(webPainter.getStagedPoses('', 0)),
            busy: webPainter.busyPoseKeys('', 0),
        });
    });
    assert.equal(pingCalls, 1, 'checkPaintReady must skip redundant paintPing when checked and lorasFile unchanged');
    assert.ok(
        midPollSnapshots.some(s => s.staged.includes(slots[0].key) && !s.busy.includes(slots[0].key) && s.busy.includes(slots[1].key)),
        'first tile must render progressively and leave busySlots while second tile is still painting',
    );
    assert.equal(Object.keys(webPainter.getStagedPoses('', 0)).length, 2);

    // Changing lorasFile invalidates cached paintPing
    store.getMeta().worldRules.painter.lorasFile = 'b.json';
    await webPainter.paintMissingExpressions(0, slots.slice(0, 1), () => {});
    assert.equal(pingCalls, 2, 'changing lorasFile must re-run paintPing in checkPaintReady');

    // Tier 2 painter.py generate_with_custom output_resolution check (Z-Image omits; Qwen 2.1 ref-edit matches target area)
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    const pyRes = spawnSync(pyBin, ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location("painter_mod", ${JSON.stringify(path.resolve(TESTS_DIR, '../server/relay/painter.py'))})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
calls = []
class FakeModel:
    def generate_image(self, **kw):
        calls.append(kw)
        return "ok"
mod.generate_with_custom(FakeModel(), {"kind": "z-image-turbo"}, {"seed": 1, "width": 768, "height": 768, "steps": 9}, "lighthouse")
mod.generate_with_custom(FakeModel(), {"kind": "qwen-image-2.1-turbo"}, {"seed": 2, "width": 768, "height": 1024, "steps": 8}, "portrait", image_paths=["ref.jpg"])
mod.generate_with_custom(FakeModel(), {"kind": "qwen-image-2.1"}, {"seed": 3, "width": 768, "height": 1024, "steps": 8}, "portrait", image_paths=["ref.jpg"])
print(json.dumps(calls))
`], { encoding: 'utf8' });
    assert.equal(pyRes.status, 0, `painter.py generate_with_custom failed: ${pyRes.stderr}`);
    const pyCalls = JSON.parse(pyRes.stdout.trim());
    assert.equal('output_resolution' in pyCalls[0], false, 'Z-Image must not pass output_resolution');
    assert.equal(pyCalls[1].output_resolution, 896, 'Qwen 2.1 Turbo 768x1024 ref edit must pass output_resolution=896');
    assert.equal(pyCalls[2].output_resolution, 896, 'Qwen 2.1 768x1024 ref edit must pass output_resolution=896');
});

test('Wave 1 T1-2, T1-3, T1-4: KV borrow !idle poll + kvBorrowReason telemetry, skipWarmPreRead isStoryWarm check, and Voice skipReread/cancelReread', async (t) => {
    const { createKvBorrowCache } = await import('../server/relay/memory-cache.mjs');
    const { createKvTelemetry } = await import('../server/relay/kv-telemetry.mjs');
    const { createEngine } = await import('../server/relay/engine.mjs');

    // 1. T1-2a: memory-cache polls !idle briefly before giving up, and reports skip reasons via onSkip
    let perfCalls = 0;
    let savedSlots = 0;
    const skips = [];
    const cache = createKvBorrowCache();
    let totalGens = 1;
    let slotSaved = false;
    const fakeKcpp = async (p) => {
        if (p === '/api/extra/perf') {
            perfCalls++;
            if (perfCalls === 1) return { ok: true, json: { idle: false, queue: 1, total_gens: totalGens, quiet: false } };
            return { ok: true, json: { idle: true, queue: 0, total_gens: totalGens, quiet: true } };
        }
        if (p === '/api/v1/model') return { ok: true, json: { result: 'koboldcpp/gemma-4-31b' } };
        if (p === '/api/admin/check_state') {
            return {
                ok: true,
                json: {
                    success: true,
                    old_states: slotSaved ? [{ tokens: 4096, size: 64 * 1024 * 1024 }] : [{ tokens: 0, size: 0 }],
                    new_tokens: 4096,
                    new_state_size: 64 * 1024 * 1024,
                },
            };
        }
        if (p === '/api/admin/save_state') { savedSlots++; slotSaved = true; return { ok: true, json: { success: true, new_tokens: 4096, new_state_size: 64 * 1024 * 1024 } }; }
        if (p === '/api/admin/load_state') return { ok: true, json: { success: true, new_tokens: 4096 } };
        if (p === '/api/admin/clear_state') { slotSaved = false; return { ok: true, json: { success: true } }; }
        return { ok: false, json: null };
    };
    const borrowed = await cache.borrow(
        fakeKcpp,
        async () => 32,
        () => true,
        null,
        { idleBackoffMs: [5, 5], onSkip: (r) => skips.push(r) },
    );
    assert.equal(typeof borrowed, 'function', 'T1-2: borrow must succeed when KoboldCpp becomes idle on retry');
    assert.equal(perfCalls, 2);
    assert.equal(savedSlots, 1);
    assert.deepEqual(skips, []);
    totalGens = 2;
    assert.equal(await borrowed(true), true, 'T1-2: borrowed finish must restore and clear slot');

    // Still-busy KoboldCpp reports not_idle; small token count reports min_tokens
    const busyKcpp = async (p) => (p === '/api/extra/perf'
        ? { ok: true, json: { idle: false, queue: 1, total_gens: 1, quiet: false } }
        : { ok: true, json: {} });
    assert.equal(
        await cache.borrow(busyKcpp, async () => 32, () => true, null, { idleBackoffMs: [5, 5], onSkip: (r) => skips.push(r) }),
        null,
    );
    const smallKcpp = async (p) => {
        if (p === '/api/extra/perf') return { ok: true, json: { idle: true, queue: 0, total_gens: 1, quiet: true } };
        if (p === '/api/v1/model') return { ok: true, json: { result: 'koboldcpp/gemma-4-31b' } };
        if (p === '/api/admin/check_state') return { ok: true, json: { success: true, old_states: [{ tokens: 0, size: 0 }], new_tokens: 300, new_state_size: 16 * 1024 * 1024 } };
        return { ok: true, json: {} };
    };
    assert.equal(
        await cache.borrow(smallKcpp, async () => 32, () => true, null, { onSkip: (r) => skips.push(r) }),
        null,
    );
    assert.deepEqual(skips, ['not_idle', 'min_tokens']);

    // 2. T1-2b: kvTelemetry records allowlisted kvBorrowReason on skip and stays strictly silent on Try
    let privateNow = false;
    const tel = createKvTelemetry({ backend: 'koboldcpp', getLane: () => 'IDLE', isPrivateActive: () => privateNow });
    tel.record({ kind: 'helper', kvBorrow: 'skip', kvBorrowReason: 'not_idle', status: 200 });
    tel.record({ kind: 'helper', kvBorrow: 'skip', kvBorrowReason: 'bogus_secret', status: 200 });
    tel.record({ kind: 'helper', kvBorrow: 'skip', kvBorrowReason: 'min_tokens', status: 200 }, { isTry: true });
    privateNow = true;
    tel.record({ kind: 'helper', kvBorrow: 'skip', kvBorrowReason: 'low_mem', status: 200 });
    privateNow = false;
    const snap = tel.snapshot();
    assert.equal(snap.recent.length, 2, 'Try and isPrivateActive entries must never be recorded');
    assert.equal(snap.recent[0].kvBorrowReason, 'not_idle');
    assert.equal(snap.recent[1].kvBorrowReason, null, 'Unknown kvBorrowReason values must be scrubbed to null');

    // 3. T1-3: /api/depart/pre-read checks engine.isStoryWarm(scope) on skipWarmPreRead (and matches tryId '' === undefined)
    let kcppCompletions = 0;
    const mockSkipWarm = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: 'koboldcpp/gemma-4-31b-it-Q4_K_M' }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: kcppCompletions }));
            }
            if (req.url === '/v1/completions') {
                kcppCompletions++;
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write('data: {"choices":[{"text":"Harbor bells chime softly."}]}\n\ndata: [DONE]\n\n');
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: 'ok' }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockSkipWarm.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockSkipWarm.close(() => r())));

    const { srv, base } = await startTestServer(t, {
        prefix: 'dep-t13-',
        makeOptions: (dir) => ({ dataRoot: path.join(dir, 'data'), kcppPort: mockSkipWarm.address().port, protectTries: false }),
    });
    await fetch(`${base}/api/characters/create`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Guide', description: 'Narrator' }),
    });
    const prose = 'Waves slap against the pilings beneath the harbor lamp. '.repeat(45);
    await fetch(`${base}/api/chats/save`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar_url: 'Guide.png', file_name: 'WarmCheck',
            chat: [
                { chat_metadata: { integrity: 't13-int-1', depart: { title: 'WarmCheck' } } },
                { name: 'Guide', is_user: false, mes: prose },
                { name: 'Alex', is_user: true, mes: '> You look out at the harbor.' },
            ],
        }),
    });
    const built = await (await fetch(`${base}/api/depart/build-prompt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'WarmCheck', generationType: 'normal', modelName: 'koboldcpp/gemma-4-31b-it-Q4_K_M', usePromptToken: true, stream: true }),
    })).json();
    // Run a story turn so engine marks storyWarm (with tryId: undefined on saved story)
    const turnR = await fetch(`${base}/api/relay/start?id=t13turn1&avatar=Guide.png&chat=WarmCheck&type=normal&len=1`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' },
        body: JSON.stringify(built.params),
    });
    assert.equal(turnR.status, 200);
    await turnR.text();
    assert.equal(srv.getRelay().engine.isStoryWarm({ user: 'default-user', avatar: 'Guide.png', chat: 'WarmCheck', tryId: '' }), true, 'T1-3: sameContext must treat tryId "" and undefined as equal');
    // While warm, respectSkipWarm:true returns 204 WITHOUT hitting KoboldCpp
    const countWarmBefore = kcppCompletions;
    const preWarm = await fetch(`${base}/api/depart/pre-read`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'WarmCheck', promptToken: built.promptToken, respectSkipWarm: true, kvDirty: false, modelName: 'koboldcpp/gemma-4-31b-it-Q4_K_M' }),
    });
    assert.equal(preWarm.status, 204, 'T1-3: warm story with respectSkipWarm must still return 204');
    assert.equal(kcppCompletions, countWarmBefore, 'T1-3: warm story skipWarmPreRead must skip KoboldCpp');
    // Invalidate server KV (simulating server voice helper skip / paint unload) while client kvDirty stays false -> MUST hit KoboldCpp!
    srv.getRelay().engine.forget('WarmCheck', { user: 'default-user', avatar: 'Guide.png' });
    assert.equal(srv.getRelay().engine.isStoryWarm({ user: 'default-user', avatar: 'Guide.png', chat: 'WarmCheck', tryId: '' }), false);
    const countBefore = kcppCompletions;
    const preCold = await fetch(`${base}/api/depart/pre-read`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'WarmCheck', promptToken: built.promptToken, respectSkipWarm: true, kvDirty: false, modelName: 'koboldcpp/gemma-4-31b-it-Q4_K_M' }),
    });
    assert.equal(preCold.status, 204, 'T1-3: pre-read completes with 204 when no jumpResult');
    assert.equal(kcppCompletions, countBefore + 1, 'T1-3: cold server KV must bypass skipWarmPreRead and warm KoboldCpp even when client kvDirty is false');

    // 4. T1-4: releaseWarmExclusive({ skipReread: true }) suppresses post-paint reread, and cancelReread aborts an active reread
    let rereadHits = 0;
    let releaseSlowReread = null;
    let loadedName = 'koboldcpp/t14-model';
    const mockRereadKcpp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: loadedName }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true }));
            }
            if (req.url === '/api/admin/reload_config') {
                const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                loadedName = b.filename === 'unload_model' ? 'koboldcpp/Inactive' : 'koboldcpp/t14-model';
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true }));
            }
            if (req.url === '/api/extra/abort') {
                if (releaseSlowReread) { releaseSlowReread(); releaseSlowReread = null; }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true }));
            }
            if (req.url === '/v1/completions') {
                const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                if (b.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write('data: {"choices":[{"text":"Story line."}]}\n\ndata: [DONE]\n\n');
                    return res.end();
                }
                rereadHits++;
                if (rereadHits === 1) {
                    releaseSlowReread = () => {
                        if (!res.writableEnded) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ text: '.' }] })); }
                    };
                    req.on('close', () => { releaseSlowReread = null; });
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: '.' }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockRereadKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockRereadKcpp.close(() => r())));

    const t14Engine = createEngine({
        backend: 'koboldcpp',
        kcppPort: mockRereadKcpp.address().port,
        adminPassword: () => 'pw',
        restoreConfig: 't14.kcpps',
        protectTries: false,
        memory: async () => 16,
        timing: { settle: 5, poll: 10, unload: 2000, load: 2000 },
        log: () => {},
    });
    await t14Engine.listen();
    t.after(() => t14Engine.close());
    const seedRes = await t14Engine.complete({
        body: { prompt: 'x'.repeat(2400), stream: true, max_tokens: 64 },
        ctx: { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'S' },
    });
    await seedRes.text();

    // Paint #1 -> warm standby -> releaseWarmExclusive({ skipReread: true }) -> 0 rereads!
    let p1Done = false;
    t14Engine.enqueueExclusive({
        user: 'u1', keepWarm: true, forceUnload: true,
        work: async () => {},
        onFinished: () => { p1Done = true; },
    });
    for (let i = 0; i < 80 && !t14Engine.isWarmExclusive; i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(p1Done, true);
    assert.equal(t14Engine.releaseWarmExclusive({ skipReread: true }), true);
    for (let i = 0; i < 80 && (t14Engine.busy || t14Engine.door.holding); i++) await new Promise(r => setTimeout(r, 15));
    await new Promise(r => setTimeout(r, 40));
    assert.equal(rereadHits, 0, 'T1-4 Mode A: releaseWarmExclusive({ skipReread: true }) must suppress post-paint reread');

    // Paint #2 -> warm standby -> normal release -> triggers slow reread -> cancelReread aborts it immediately!
    t14Engine.enqueueExclusive({
        user: 'u1', keepWarm: true, forceUnload: true,
        work: async () => {},
        onFinished: () => {},
    });
    for (let i = 0; i < 80 && !t14Engine.isWarmExclusive; i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(t14Engine.releaseWarmExclusive(), true);
    for (let i = 0; i < 80 && rereadHits < 1; i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(rereadHits, 1, 'Normal releaseWarmExclusive must still trigger post-paint reread');
    assert.equal(t14Engine.cancelReread(), true, 'T1-4 Mode B: cancelReread must abort active post-paint reread');
    for (let i = 0; i < 80 && t14Engine.door.active > 0; i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(t14Engine.door.active, 0, 'T1-4 Mode B: door.active must drop to 0 promptly after cancelReread');

    // Paint #3 (playtest regression): releaseWarmExclusive({ skipReread: true }) called MID-PAINT skips Warm Standby AND skips reread!
    let finishMidPaint = null;
    const midStarted = new Promise((r) => {
        t14Engine.enqueueExclusive({
            user: 'u1', keepWarm: true, forceUnload: true,
            work: async () => {
                r();
                await new Promise((done) => { finishMidPaint = done; });
            },
            onFinished: () => {},
        });
    });
    await midStarted;
    const rereadsBeforeMid = rereadHits;
    assert.equal(t14Engine.releaseWarmExclusive({ skipReread: true }), true, 'mid-paint releaseWarmExclusive must latch pending release');
    finishMidPaint();
    for (let i = 0; i < 80 && (t14Engine.busy || t14Engine.door.holding || t14Engine.isWarmExclusive); i++) await new Promise(r => setTimeout(r, 15));
    await new Promise(r => setTimeout(r, 40));
    assert.equal(t14Engine.isWarmExclusive, false, 'mid-paint releaseWarmExclusive must skip Warm Standby on finish');
    assert.equal(t14Engine.door.holding, false, 'mid-paint releaseWarmExclusive must release GPU immediately on finish');
    assert.equal(rereadHits, rereadsBeforeMid, 'mid-paint releaseWarmExclusive({ skipReread: true }) must suppress post-paint reread');

    // memory-cache.mjs fails fast (1 perf call, 0 backoff sleeps) when /api/extra/perf returns null
    let nullPerfCalls = 0;
    const nullKcpp = async (p) => {
        if (p === '/api/extra/perf') { nullPerfCalls++; return { ok: false, json: null }; }
        return { ok: false, json: null };
    };
    const tNull0 = Date.now();
    await cache.borrow(nullKcpp, async () => 32, () => true, null, { idleBackoffMs: [80, 80, 80] });
    assert.equal(nullPerfCalls, 1, 'null /api/extra/perf must fail fast without sleeping through backoff');
    assert.ok(Date.now() - tNull0 < 100);
});

test('Wave 2 T2-3, T2-6, T2-9, T2-10: pre-read headroom skip, openai-compat multi-slot warm/restored, pack SSE suppression, and paint ref dedup', async (t) => {
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { runHelperCompletion } = await import('../server/relay/llm-backend.mjs');
    const { registerPaintRoutes } = await import('../server/relay/paint-routes.mjs');

    // 1. T2-6: openai-compat with id_slot > 0 preserves storyWarm & returns restored: true with zero buffering
    const seenBodies = [];
    const mockLlama = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ data: [{ id: 'gemma-4-31b' }] }));
            }
            if (req.url === '/props') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 32768 } }));
            }
            if (req.url === '/v1/completions') {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                seenBodies.push(body);
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write('data: {"choices":[{"text":"Lantern light flickers."}]}\n\ndata: [DONE]\n\n');
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: '{"ok":true}' }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockLlama.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockLlama.close(() => r())));

    const compatEngine = createEngine({
        backend: 'openai-compat',
        kcppPort: mockLlama.address().port,
        protectTries: false,
        log: () => {},
    });
    await compatEngine.listen();
    t.after(() => compatEngine.close());
    const scope = { user: 'u1', role: 'admin', avatar: 'A.png', chat: 'SlotStory' };
    const stRes = await compatEngine.complete({
        body: { prompt: 'x'.repeat(2400), stream: true, max_tokens: 48, id_slot: 0, cache_prompt: true },
        ctx: scope,
    });
    await stRes.text();
    assert.equal(compatEngine.isStoryWarm({ ...scope, tryId: '' }), true);
    const helpOut = await runHelperCompletion({
        engine: compatEngine,
        prompt: 'Summarize briefly.',
        ctx: scope,
        modelName: 'gemma-4-31b',
        totalSlots: 2,
        apiType: 'openai-compat',
    });
    assert.equal(helpOut.ok, true);
    assert.equal(seenBodies.at(-1).id_slot, 1, 'Multi-slot helper must route to id_slot 1');
    assert.equal(helpOut.restored, true, 'T2-6: id_slot > 0 helper must report restored: true');
    assert.equal(compatEngine.isStoryWarm({ ...scope, tryId: '' }), true, 'T2-6: id_slot > 0 helper must preserve slot-0 storyWarm');

    // 2. T2-3 + T2-9 (server): pre-read skips readJsonlFile when comfortably within steady headroom; pack save/delete does NOT publish book-saved
    let preReadHits = 0;
    const mockKcpp = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: 'koboldcpp/t23-model' }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: preReadHits }));
            }
            if (req.url === '/v1/completions') {
                preReadHits++;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: '.' }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockKcpp.close(() => r())));

    const { srv, base, tmp } = await startTestServer(t, {
        prefix: 'dep-w2-srv-',
        makeOptions: (dir) => ({ dataRoot: path.join(dir, 'data'), kcppPort: mockKcpp.address().port, protectTries: false }),
    });
    await fetch(`${base}/api/characters/create`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Guide', description: 'Narrator' }),
    });
    const storyText = 'Lanterns sway over the wet quay stones as the ferry approaches. '.repeat(45);
    await fetch(`${base}/api/chats/save`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            avatar_url: 'Guide.png', file_name: 'HeadroomStory',
            chat: [
                { chat_metadata: { integrity: 't23-int-1', depart: { title: 'HeadroomStory' } } },
                { name: 'Guide', is_user: false, mes: storyText },
                { name: 'Alex', is_user: true, mes: '> You look down the pier.' },
            ],
        }),
    });
    const built = await (await fetch(`${base}/api/depart/build-prompt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Guide.png', file: 'HeadroomStory', generationType: 'normal', modelName: 'koboldcpp/t23-model', usePromptToken: true, stream: true }),
    })).json();
    // Corrupt the on-disk file momentarily -- if T2-3 pre-check works, readJsonlFile is NEVER called and pre-read succeeds!
    const chatDiskPath = path.join(tmp, 'data', 'default-user', 'chats', 'Guide', 'HeadroomStory.jsonl');
    const savedDiskBytes = fs.readFileSync(chatDiskPath, 'utf8');
    fs.writeFileSync(chatDiskPath, '{NOT_VALID_JSON');
    try {
        const preRes = await fetch(`${base}/api/depart/pre-read`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Guide.png', file: 'HeadroomStory', promptToken: built.promptToken,
                steadyWindow: true, lastReplyLength: 400,
                windowStats: { start: 0, tokens: 4000, budget: 19980, baseBudget: 19980, charsPerToken: 4, lastIndex: 1 },
                modelName: 'koboldcpp/t23-model',
            }),
        });
        assert.equal(preRes.status, 204, 'T2-3: under-headroom pre-read must skip readJsonlFile completely');
        assert.equal(preReadHits, 1);
    } finally {
        fs.writeFileSync(chatDiskPath, savedDiskBytes);
    }

    // T2-9 server: saving and deleting a World Rules pack must NOT emit book-saved SSE
    const events = [];
    const origPublish = srv.eventBus?.publish;
    if (srv.eventBus && origPublish) {
        srv.eventBus.publish = (type, payload, opts) => {
            events.push(type);
            return origPublish.call(srv.eventBus, type, payload, opts);
        };
    }
    const savePack = await fetch(`${base}/api/depart/world-rules/packs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'harbor-pack', rules: { name: 'Harbor Pack', enabled: true } }),
    });
    assert.equal(savePack.status, 200);
    const delPack = await fetch(`${base}/api/depart/world-rules/packs/harbor-pack`, { method: 'DELETE' });
    assert.equal(delPack.status, 200);
    assert.equal(events.includes('book-saved'), false, 'T2-9: pack save/delete must NOT publish book-saved');

    // 3. T2-10 (server): withReferencePictures deduplicates shared ref reads across a 5-tile batch
    const refDir = path.join(tmp, 'ref-user', 'user', 'images', 'Guide');
    const refChatDir = path.join(tmp, 'ref-user', 'chats', 'Guide');
    fs.mkdirSync(refDir, { recursive: true });
    fs.mkdirSync(refChatDir, { recursive: true });
    fs.writeFileSync(path.join(refChatDir, 'RefStory.jsonl'), `${JSON.stringify({ chat_metadata: { integrity: 'ref-1', depart: {} } })}\n`);
    const refPath = path.join(refDir, 'portrait.jpg');
    fs.writeFileSync(refPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    let receivedItems = null;
    const routes = new Map();
    const fakeRouter = {
        get: () => {},
        post: (p, ...handlers) => routes.set(p, handlers.at(-1)),
        delete: () => {},
    };
    registerPaintRoutes(fakeRouter, {
        painter: {
            provider: 'mflux',
            listModels: async () => ({ standard: [], nsfw: [] }),
            problems: () => [],
            resolveModel: () => null,
            start: ({ items }) => { receivedItems = items; return 'job-dedup-1'; },
            status: () => ({ id: 'job-dedup-1', phase: 'done' }),
            onEvictUser: () => {},
            onClose: () => {},
        },
        memory: createMemoryStore(),
        userKey: () => 'u-dedup',
        matchesTry: () => true,
        staleTry: () => false,
    });
    const origReadFile = fs.promises.readFile;
    let refReadCount = 0;
    fs.promises.readFile = async (p, ...rest) => {
        if (String(p) === refPath) refReadCount++;
        return origReadFile.call(fs.promises, p, ...rest);
    };
    try {
        const paintHandler = routes.get('/paint');
        let respJson = null;
        const fakeReq = {
            headers: {},
            user: {
                profile: { handle: 'u-dedup', role: 'admin' },
                directories: {
                    root: path.join(tmp, 'ref-user'),
                    userImages: path.join(tmp, 'ref-user', 'user', 'images'),
                    chats: path.join(tmp, 'ref-user', 'chats'),
                    worlds: path.join(tmp, 'ref-user', 'worlds'),
                },
            },
            body: {
                avatar: 'Guide.png',
                character: 'Guide',
                chat: 'RefStory',
                items: Array.from({ length: 5 }, (_, i) => ({
                    id: `pose-${i}`,
                    prompt: `Pose ${i} [ref: Guide = user/images/Guide/portrait.jpg]`,
                    slot: 'standard',
                    refs: true,
                })),
            },
        };
        const fakeRes = {
            statusCode: 200,
            status(c) { this.statusCode = c; return this; },
            sendStatus(c) { this.statusCode = c; return this; },
            json(obj) { respJson = obj; return this; },
        };
        await paintHandler(fakeReq, fakeRes);
        assert.equal(fakeRes.statusCode, 200);
        assert.equal(respJson?.job, 'job-dedup-1');
        assert.equal(refReadCount, 1, 'T2-10: 5-tile batch sharing 1 portrait ref must read it ONCE, not 5 times');
        assert.equal(receivedItems.length, 5);
        assert.ok(receivedItems.every(it => it.ref_images?.['user/images/Guide/portrait.jpg'] === Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')));
    } finally {
        fs.promises.readFile = origReadFile;
    }
});

test('Thinking plumbing (Option A): /api/depart/build-prompt thinking headroom and voice completedText reasoning guards', async (t) => {
    const { base } = await startTestServer(t, {
        prefix: 'depart-think-headroom-',
        makeOptions: (dir) => ({
            dataRoot: path.join(dir, 'data'),
            modelsDir: path.join(dir, 'models'),
            kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59991, protectTries: false },
        }),
    });
    const reqBody = {
        avatar: 'Narrator.png',
        file: 'Story',
        character: { name: 'Narrator', description: 'Calm narrator.' },
        chat: [{ name: 'Traveler', is_user: true, mes: 'Look around.' }],
        chatMetadata: {},
        modelName: 'gemma-4-31b-it.gguf',
        capabilities: { promptFormat: 'gemma4', thinkingStyle: 'gemma_channel', nCtx: 20480 },
    };

    const rOff = await fetch(`${base}/api/depart/build-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqBody, settings: { length: 'auto', skipThinking: true } }),
    }).then(r => r.json());
    assert.equal(rOff.params.max_tokens, 550, 'skipThinking: true keeps exact REPLY_TOKENS.auto (550)');
    assert.equal(rOff.params.max_new_tokens, 550);

    const rOn = await fetch(`${base}/api/depart/build-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqBody, settings: { length: 'auto', skipThinking: false } }),
    }).then(r => r.json());
    assert.equal(rOn.params.max_tokens, 1574, 'skipThinking: false adds +1024 thinking headroom (550 + 1024)');
    assert.equal(rOn.params.max_new_tokens, 1574);

    const rExplicit = await fetch(`${base}/api/depart/build-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqBody, maxTokens: 400, settings: { length: 'auto', skipThinking: false } }),
    }).then(r => r.json());
    assert.equal(rExplicit.params.max_tokens, 400, 'explicit maxTokens override is preserved verbatim');

    const { completedText } = await import('../server/relay/voice/cache.mjs');
    assert.equal(completedText([Buffer.from('data: {"choices":[{"delta":{"reasoning":"plan"}}]}\n\ndata: {"choices":[{"delta":{"content":"Hi."}}]}\n\ndata: [DONE]\n\n')]), '');
    assert.equal(completedText([Buffer.from('data: {"choices":[{"delta":{"content":"[THINK]plan[/THINK]Hi."}}]}\n\ndata: [DONE]\n\n')]), '');
    assert.equal(completedText([Buffer.from('data: {"choices":[{"delta":{"content":"Hi."}}]}\n\ndata: [DONE]\n\n')]), 'Hi.');
});
