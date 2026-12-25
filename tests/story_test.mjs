#!/usr/bin/env node
/**
 * Fast Story & Model Test Runner (Synthetic 32k Stress + Live Throwaway-Try Benchmark).
 *
 * Usage:
 *   node tests/story_test.mjs                        # Instant synthetic 40-turn / ~24k-token story test (~150ms)
 *   node tests/story_test.mjs --live                 # Live throwaway-Try test against warm :8000 (~5s)
 *   node tests/story_test.mjs --live --turns 2 --tokens 160 --do "inspect the lantern" --abort
 *
 * Privacy guarantee:
 *   - Synthetic mode runs strictly in /tmp against an in-process fake KoboldCpp.
 *   - Live mode ONLY creates an ephemeral RAM-only Try with synthetic lighthouse prose,
 *     never lists or touches user stories, never plays audio, and always discards the Try in `finally`.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDepartServer } from '../server/app.mjs';
import { forkMetadata } from '../shared/lib/memory.js';
import { startFakeKobold } from './lib/fixtures.mjs';

function parseArgs(argv) {
    const out = { live: false, turns: 1, tokens: 140, passages: 6, doText: '', sayText: '', abort: true, preRead: true, port: 8000, quiet: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--live') out.live = true;
        else if (a === '--no-abort') out.abort = false;
        else if (a === '--no-pre-read') out.preRead = false;
        else if (a === '--quiet') out.quiet = true;
        else if (a === '--long') out.passages = 36;
        else if (a === '--passages' && argv[i + 1]) out.passages = Math.max(2, Number(argv[++i]) || 6);
        else if (a === '--turns' && argv[i + 1]) out.turns = Math.max(1, Number(argv[++i]) || 1);
        else if (a === '--tokens' && argv[i + 1]) out.tokens = Math.max(32, Number(argv[++i]) || 140);
        else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]) || 8000;
        else if (a === '--do' && argv[i + 1]) out.doText = argv[++i];
        else if (a === '--say' && argv[i + 1]) out.sayText = argv[++i];
    }
    return out;
}

async function jpost(url, body, headers = {}) {
    const t0 = performance.now();
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, headers: res.headers, data, bytes: Buffer.byteLength(text), ms: performance.now() - t0 };
}

function buildSyntheticLines({ title, book, tryId = '', count = 36 }) {
    const baseHeader = {
        user_name: 'Alex',
        character_name: 'Depart Narrator',
        chat_metadata: {
            integrity: crypto.randomUUID(),
            book: book,
            depart: {
                title,
                essentials: 'An old stone lighthouse on a quiet rocky headland at dusk.',
                isolate: true,
                memories: [],
            },
        },
    };
    if (tryId) {
        const { metadata } = forkMetadata(baseHeader.chat_metadata, {
            index: -1,
            total: 0,
            parentId: '',
            parentTitle: title,
            title: `${title} — Try`,
            rootTitle: title,
            integrity: crypto.randomUUID(),
            temporary: true,
        });
        metadata.book = book;
        metadata.depart.tryId = tryId;
        metadata.depart.isolate = true;
        baseHeader.chat_metadata = metadata;
    }
    const lines = [baseHeader];
    for (let i = 0; i < count; i++) {
        lines.push({
            name: i % 2 === 0 ? 'Depart Narrator' : 'Alex',
            is_user: i % 2 === 1,
            is_system: false,
            send_date: new Date(Date.now() - (count - i) * 60000).toISOString(),
            mes: i % 2 === 0
                ? `Passage ${i + 1}: Silver fog curls past the brass rail of the lighthouse gallery while the sea strikes the slate cliffs below. Warden Hale checks the wick and listens for the harbour bell buoy across the cold water.`
                : `> You check the brass pressure gauge on lantern ${i + 1} and watch the headland.`,
        });
    }
    return lines;
}

async function runSyntheticStress(opts) {
    const tAll = performance.now();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-story-stress-'));
    const pwFile = path.join(tmp, '.kcpp-pw');
    fs.writeFileSync(pwFile, 'stress-pw\n', { mode: 0o600 });

    const seenPrompts = [];
    const fakeKcpp = await startFakeKobold({
        streamChunks: ['The beacon sweeps the fog in slow gold arcs.'],
        onCompletion: (body) => seenPrompts.push(String(body?.prompt || '')),
    });
    const srv = await createDepartServer({
        port: 0,
        dataRoot: tmp,
        kcppPort: fakeKcpp.port,
        adminPasswordFile: pwFile,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
    });
    const port = await srv.listen();

    try {
        const base = `http://127.0.0.1:${port}`;
        const relay = `${base}/api/relay`;
        const avatar = 'Depart Narrator.png';
        const file = 'LongLighthouse';
        const book = 'Chat Book LongLighthouse';

        await jpost(`${base}/api/characters/create`, { name: 'Depart Narrator', description: 'Narrator.' });
        await jpost(`${base}/api/books/edit`, {
            name: book,
            data: {
                entries: {
                    0: { uid: 0, comment: 'Warden Hale', key: ['Hale', 'warden'], content: 'Keeper of the headland light.' },
                    1: { uid: 1, comment: 'Harbour Bell', key: ['bell buoy', 'harbour'], content: 'Brass warning bell anchored off the reef.' },
                },
            },
        });
        const lines = buildSyntheticLines({ title: 'Long Lighthouse', book, count: 160 });
        const saved = await jpost(`${base}/api/chats/save`, { avatar_url: avatar, file_name: file, chat: lines });
        assert.equal(saved.status, 200);

        // Cold vs warm build-prompt across Gemma 4 AND Qwen3.6 (omitted chat + promptToken)
        const bGemma1 = await jpost(`${base}/api/depart/build-prompt`, {
            avatar, file, generationType: 'normal', maxContext: 20480, extraHistory: 4096, maxTokens: 320,
            modelName: 'glistening-gem-31b-v2.2', usePromptToken: true,
        });
        assert.equal(bGemma1.status, 200);
        assert.ok(bGemma1.data.promptToken?.startsWith('pt_'));
        assert.equal(bGemma1.data.params.prompt, undefined);
        assert.equal(bGemma1.data.gemma4, true);

        const bGemma2 = await jpost(`${base}/api/depart/build-prompt`, {
            avatar, file, generationType: 'normal', maxContext: 20480, extraHistory: 4096, maxTokens: 320,
            modelName: 'glistening-gem-31b-v2.2', usePromptToken: true, previousCardPosition: bGemma1.data.cardPosition,
        });
        assert.equal(bGemma2.status, 200);

        const bQwen = await jpost(`${base}/api/depart/build-prompt`, {
            avatar, file, generationType: 'normal', maxContext: 20480, maxTokens: 320,
            modelName: 'Qwen3.6-27B-UD-Q6_K_XL', usePromptToken: true,
        });
        assert.equal(bQwen.status, 200);
        assert.equal(bQwen.data.gemma4, false);

        // Stream a turn resolving promptToken
        const st = await fetch(`${relay}/start?id=stress01&avatar=${encodeURIComponent(avatar)}&chat=${encodeURIComponent(file)}&type=normal&len=160&device=cli`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bGemma2.data.params),
        });
        assert.equal(st.status, 200);
        const sse = await st.text();
        assert.ok(sse.includes('The beacon sweeps'));
        assert.ok(seenPrompts.at(-1).includes('Warden Hale'), 'Story Card must inject into resolved prompt');

        // Private Try full roundtrip + wipe verification
        const tryFile = `Depart Try stress-${crypto.randomUUID()}`;
        const tryBook = `Chat Book ${tryFile}`;
        const cr = await jpost(`${relay}/memory/create`, { avatar, file: tryFile, parent: file, book: tryBook, isolated: true, protocol: 5 });
        assert.equal(cr.status, 200);
        const tryLines = buildSyntheticLines({ title: 'Try Stress', book: tryBook, tryId: cr.data.id, count: 60 });
        assert.equal((await jpost(`${relay}/memory/chats/save`, { avatar_url: avatar, file_name: tryFile, tryId: cr.data.id, chat: tryLines })).status, 200);
        const bTryCold = await jpost(`${base}/api/depart/build-prompt`, { avatar, file: tryFile, tryId: cr.data.id, modelName: 'glistening-gem-31b-v2.2', usePromptToken: true });
        const bTryWarm = await jpost(`${base}/api/depart/build-prompt`, { avatar, file: tryFile, tryId: cr.data.id, modelName: 'glistening-gem-31b-v2.2', usePromptToken: true });
        assert.equal(bTryCold.status, 200);
        assert.equal(bTryWarm.status, 200);
        const drop = await jpost(`${relay}/delete-fork`, { avatar, file: tryFile, tryId: cr.data.id, temporary: true });
        assert.equal(drop.status, 200);
        assert.equal(srv.getRelay().memory.all().length, 0);

        if (!opts.quiet) {
            console.log(`PASS  Synthetic 160-passage story stress (${(performance.now() - tAll).toFixed(0)}ms total)`);
            console.log(`      Gemma4 build-prompt: cold=${bGemma1.ms.toFixed(1)}ms warm=${bGemma2.ms.toFixed(1)}ms (${bGemma1.data.fittedTokens} tok, res=${bGemma1.bytes}B)`);
            console.log(`      Qwen3.6 build-prompt: ${bQwen.ms.toFixed(1)}ms (${bQwen.data.fittedTokens} tok)`);
            console.log(`      Try 60-passage build-prompt: cold=${bTryCold.ms.toFixed(1)}ms warm=${bTryWarm.ms.toFixed(1)}ms (discarded cleanly)`);
        }
    } finally {
        await srv.close();
        await fakeKcpp.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

async function runLiveThrowawayTry(opts) {
    const base = `http://127.0.0.1:${opts.port}`;
    const relay = `${base}/api/relay`;
    const health0 = await (await fetch(`${relay}/health`)).json();
    if (!health0.ok || !health0.frontDoor?.listening) {
        throw new Error(`Depart Relay on :${opts.port} is not ready: ${JSON.stringify(health0)}`);
    }
    if (health0.triesInMemory > 0 || health0.frontDoor.active > 0 || health0.painterBusy || health0.modelSwitching) {
        throw new Error(`Refusing to run live test while Depart is busy: ${JSON.stringify(health0)}`);
    }

    const models = await (await fetch(`${relay}/models`)).json().catch(() => ({ current: '' }));
    const modelName = models.current || 'glistening-gem-31b-v2.2';
    const uuid = crypto.randomUUID();
    const avatar = 'Depart Narrator.png';
    const tryFile = `Depart Try cli-${uuid}`;
    const tryBook = `Chat Book ${tryFile}`;
    let tryId = '';

    try {
        const cr = await jpost(`${relay}/memory/create`, {
            avatar, file: tryFile, parent: '', book: tryBook, character: 'Depart Narrator', isolated: true, protocol: 5,
        });
        assert.equal(cr.status, 200, `createTry failed: ${JSON.stringify(cr.data)}`);
        tryId = cr.data.id;

        const lines = buildSyntheticLines({ title: 'CLI Live Benchmark', book: tryBook, tryId, count: opts.passages });
        if (opts.doText) {
            lines.push({ name: 'Alex', is_user: true, is_system: false, send_date: new Date().toISOString(), mes: `> You ${opts.doText.replace(/^(?:you\s+)/i, '')}` });
        } else if (opts.sayText) {
            lines.push({ name: 'Alex', is_user: true, is_system: false, send_date: new Date().toISOString(), mes: `> You say "${opts.sayText}"` });
        }
        const saved = await jpost(`${relay}/memory/chats/save`, { avatar_url: avatar, file_name: tryFile, tryId, chat: lines });
        assert.equal(saved.status, 200, `saveTry failed: ${JSON.stringify(saved.data)}`);
        await jpost(`${relay}/memory/books/edit`, {
            name: tryBook, avatar_url: avatar, file: tryFile, tryId,
            data: { entries: { 0: { uid: 0, comment: 'Warden Hale', key: ['Hale', 'lighthouse'], content: 'Veteran keeper of the headland light.' } } },
        });

        let lastBuilt = null;
        for (let t = 1; t <= opts.turns; t++) {
            const payload = {
                tryId, avatar, file: tryFile, generationType: 'normal',
                maxContext: 20480, maxTokens: opts.tokens, modelName, usePromptToken: true, stream: true,
            };
            const built = await jpost(`${base}/api/depart/build-prompt`, payload);
            assert.equal(built.status, 200, `build-prompt failed: ${JSON.stringify(built.data)}`);
            lastBuilt = built;

            const jobId = `cli${Date.now().toString(36)}${t}`;
            const t0 = performance.now();
            let ttftMs = 0;
            let bytes = 0;
            let replyText = '';
            const res = await fetch(`${relay}/start?id=${jobId}&avatar=${encodeURIComponent(avatar)}&chat=${encodeURIComponent(tryFile)}&type=normal&len=${lines.length - 1}&device=cli`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' },
                body: JSON.stringify(built.data.params),
            });
            assert.equal(res.status, 200, `/start failed (${res.status})`);
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let carry = '';
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (!value?.byteLength) continue;
                if (!ttftMs) ttftMs = performance.now() - t0;
                bytes += value.byteLength;
                const chunk = carry + dec.decode(value, { stream: true });
                const parts = chunk.split(/\r?\n/);
                carry = parts.pop() || '';
                for (const line of parts) {
                    if (!line.startsWith('data:')) continue;
                    const s = line.slice(5).trim();
                    if (s === '[DONE]') continue;
                    try { replyText += JSON.parse(s)?.choices?.[0]?.text || ''; } catch { /* ignore */ }
                }
            }
            const totalMs = performance.now() - t0;
            await fetch(`${relay}/ack?id=${jobId}&received=${bytes}`, { method: 'POST' });
            console.log(`Turn ${t}/${opts.turns} [${modelName}] | build=${built.ms.toFixed(1)}ms (${built.data.fittedTokens} tok, res=${built.bytes}B) | TTFT=${ttftMs.toFixed(0)}ms | total=${totalMs.toFixed(0)}ms | chars=${replyText.trim().length}`);

            if (t < opts.turns) {
                lines.push({ name: 'Depart Narrator', is_user: false, is_system: false, send_date: new Date().toISOString(), mes: replyText.trim() });
                const nextStamp = saved.headers.get('x-depart-stamp') || undefined;
                const up = await jpost(`${relay}/memory/chats/save`, { avatar_url: avatar, file_name: tryFile, tryId, chat: lines, expected: nextStamp });
                if (up.status === 200) saved.headers = up.headers;
            }
        }

        if (opts.abort) {
            const bAb = await jpost(`${base}/api/depart/build-prompt`, {
                tryId, avatar, file: tryFile, generationType: 'normal', maxContext: 20480, maxTokens: 400, modelName, usePromptToken: true, stream: true,
            });
            const abId = `ab${Date.now().toString(36)}`;
            const r = await fetch(`${relay}/start?id=${abId}&avatar=${encodeURIComponent(avatar)}&chat=${encodeURIComponent(tryFile)}&type=normal&len=${lines.length - 1}&device=cli`, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' }, body: JSON.stringify(bAb.data.params),
            });
            const rd = r.body.getReader();
            await rd.read();
            const tAb = performance.now();
            const ab = await jpost(`${relay}/abort?id=${abId}`, {});
            const abMs = performance.now() - tAb;
            try { while (!(await rd.read()).done) {} } catch { /* closed */ }
            console.log(`Keyed Stop /abort: ${abMs.toFixed(1)}ms (status=${ab.status}, state=${ab.data?.state})`);
        }

        if (opts.preRead && lastBuilt?.data?.promptToken) {
            const tPre = performance.now();
            const pre = await fetch(`${base}/api/depart/pre-read`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ promptToken: lastBuilt.data.promptToken, lastStoryText: lines.at(-1).mes, tryId, avatar, file: tryFile }),
            });
            console.log(`Server-side /pre-read: status=${pre.status} in ${(performance.now() - tPre).toFixed(0)}ms`);
        }
    } finally {
        if (tryId) {
            await jpost(`${relay}/delete-fork`, { avatar, file: tryFile, tryId, temporary: true });
        }
        const hEnd = await (await fetch(`${relay}/health`)).json();
        assert.equal(hEnd.triesInMemory, 0, 'Throwaway Try must be completely discarded');
        console.log(`Live health clean: triesInMemory=${hEnd.triesInMemory}, active=${hEnd.frontDoor?.active}, painterAvailable=${hEnd.painterAvailable}`);
    }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.live) await runLiveThrowawayTry(opts);
else await runSyntheticStress(opts);
