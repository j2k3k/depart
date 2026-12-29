/**
 * Exhaustive Optional External Importers Add-on Test Suite
 * (AI Dungeon + NovelAI + KoboldAI / KoboldAI Lite + ZIP + MessagePack + UI + Live Install).
 *
 * Self-skips cleanly inside unpacked core Depart release tarballs where `addons-src/` is excluded.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDepartServer } from '../server/app.mjs';
import { writePngCard } from '../server/util.mjs';
import { bookBoundToStory, tidyStories } from '../server/relay/cleanup.mjs';
import { parseSayLine } from '../shared/lib/text.js';
import { html, raw, setHtml } from '../web/js/html.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ADDON_SRC = path.join(ROOT, 'addons-src', 'importers');
const HAS_ADDON_SRC = fs.existsSync(path.join(ADDON_SRC, 'index.mjs'));

const loadSrc = (rel) => import(pathToFileURL(path.join(ADDON_SRC, rel)).href);

function buildTestZip(entries, { encryptFirst = false, spoofUncompSize = null } = {}) {
    const localParts = [], centralParts = [];
    let offset = 0;
    for (let i = 0; i < entries.length; i++) {
        const ent = entries[i];
        const nameBuf = Buffer.from(ent.name, 'utf8');
        const rawBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data ?? ''), 'utf8');
        const method = ent.method === 0 ? 0 : 8;
        const comp = method === 0 ? rawBuf : zlib.deflateRawSync(rawBuf);
        const flags = (encryptFirst && i === 0) ? 0x0001 : 0x0000;
        const uncompField = (spoofUncompSize !== null && i === 0) ? spoofUncompSize : rawBuf.length;

        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(flags, 6); lfh.writeUInt16LE(method, 8);
        lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(uncompField, 22); lfh.writeUInt16LE(nameBuf.length, 26);
        localParts.push(lfh, nameBuf, comp);

        const cdfh = Buffer.alloc(46);
        cdfh.writeUInt32LE(0x02014b50, 0); cdfh.writeUInt16LE(20, 4); cdfh.writeUInt16LE(20, 6); cdfh.writeUInt16LE(flags, 8); cdfh.writeUInt16LE(method, 10);
        cdfh.writeUInt32LE(comp.length, 20); cdfh.writeUInt32LE(uncompField, 24); cdfh.writeUInt16LE(nameBuf.length, 28); cdfh.writeUInt32LE(offset, 42);
        centralParts.push(cdfh, nameBuf);
        offset += lfh.length + nameBuf.length + comp.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildTestPngWithText(keyword, base64Payload) {
    const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
    }
    const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        let c = 0xffffffff;
        for (let i = 0; i < body.length; i++) c = crcTable[(c ^ body[i]) & 0xff] ^ (c >>> 8);
        const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
        return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
    const idat = zlib.deflateSync(Buffer.from([0, 10, 10, 10]));
    return Buffer.concat([
        PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', idat),
        chunk('tEXt', Buffer.concat([Buffer.from(`${keyword}\0`, 'latin1'), Buffer.from(base64Payload, 'latin1')])),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

function packTestMsgpack(value, MsgpackExt) {
    const out = [], enc = new TextEncoder(), slotOf = new Map();
    let nextSlot = 0;
    const pushBytes = (...bs) => { for (const b of bs) out.push(b & 0xff); };
    const pushU16 = (n) => pushBytes(n >> 8, n & 0xff);
    const pushU32 = (n) => pushBytes((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    const writeStr = (s) => {
        const b = enc.encode(s);
        if (b.length < 32) pushBytes(0xa0 | b.length);
        else if (b.length < 256) pushBytes(0xd9, b.length);
        else { pushBytes(0xda); pushU16(b.length); }
        for (const x of b) out.push(x);
    };
    const writeArr = (arr) => {
        if (arr.length < 16) pushBytes(0x90 | arr.length); else { pushBytes(0xdc); pushU16(arr.length); }
        for (const item of arr) write(item);
    };
    const write = (v) => {
        if (v === undefined) { pushBytes(0xd4, 0x00, 0x00); return; }
        if (v === null) { pushBytes(0xc0); return; }
        if (v === false) { pushBytes(0xc2); return; }
        if (v === true) { pushBytes(0xc3); return; }
        if (typeof v === 'number') {
            if (Number.isInteger(v) && v >= 0 && v < 64) { pushBytes(v); return; }
            if (Number.isInteger(v) && v >= 64 && v < 256) { pushBytes(0xcc, v); return; }
            if (Number.isInteger(v) && v >= 256 && v < 65536) { pushBytes(0xcd); pushU16(v); return; }
            if (Number.isInteger(v) && v < 0 && v >= -32) { pushBytes(256 + v); return; }
            const dv = new DataView(new ArrayBuffer(8)); dv.setFloat64(0, v); pushBytes(0xcb, ...new Uint8Array(dv.buffer)); return;
        }
        if (typeof v === 'string') { writeStr(v); return; }
        if (Array.isArray(v)) { writeArr(v); return; }
        if (v instanceof Set) { pushBytes(0xd4, 115, 0x00); writeArr([...v]); return; }
        if (v instanceof Date) { pushBytes(0xd6, 0xff); pushU32(Math.floor(v.getTime() / 1000) >>> 0); return; }
        if (v instanceof MsgpackExt) { pushBytes(0xd4, v.type, 0x00); write(v.value); return; }
        if (v instanceof Map) {
            if (v.size < 16) pushBytes(0x80 | v.size); else { pushBytes(0xde); pushU16(v.size); }
            for (const [k, val] of v) { write(k); write(val); }
            return;
        }
        const keys = Object.keys(v), sig = JSON.stringify(keys);
        if (slotOf.has(sig)) { pushBytes(0x40 | slotOf.get(sig)); for (const k of keys) write(v[k]); }
        else { const slot = nextSlot++; slotOf.set(sig, slot); pushBytes(0xd4, 0x72, 0x40 | slot); writeArr(keys); for (const k of keys) write(v[k]); }
    };
    write(value);
    return new Uint8Array(out);
}

test('Importers add-on unit & security: ZIP, MessagePack DoS/pollution, AI Dungeon, NovelAI, KoboldAI & standalone UI', { skip: !HAS_ADDON_SRC }, async () => {
    const [common, zip, msgpack, aid, nai, entry, ui] = await Promise.all([
        loadSrc('lib/common.mjs'),
        loadSrc('lib/zip-reader.mjs'),
        loadSrc('lib/msgpack-unpack.mjs'),
        loadSrc('lib/aidungeon.mjs'),
        loadSrc('lib/novelai.mjs'),
        loadSrc('index.mjs'),
        loadSrc('ui.js'),
    ]);

    // 1. ZIP hardening (Store/Deflate, binary skip, zip-slip ignore, encryption, spoofed zip-bomb)
    const testZip = buildTestZip([
        { name: '__MACOSX/._a.json', data: 'junk', method: 0 },
        { name: 'cover.png', data: Buffer.from([137, 80, 78, 71]), method: 0 },
        { name: '../../etc/passwd.json', data: '{"evil":true}', method: 8 },
        { name: 'backup/adv.json', data: JSON.stringify({ title: 'Zip Adv', actions: [{ type: 'start', text: 'Opening.' }] }), method: 8 },
        { name: 'backup/cards/cards.json', data: JSON.stringify([{ keys: 'Bram', value: 'Harbour keeper.', title: 'Bram', type: 'character' }]), method: 0 },
    ]);
    assert.equal(zip.isZipBuffer(testZip), true);
    const zOut = zip.readZipTextEntries(testZip);
    assert.equal(zOut.files.length, 2);
    assert.equal(zOut.skippedBinaryCount, 1);
    assert.throws(() => zip.readZipTextEntries(buildTestZip([{ name: 'a.json', data: '[]' }], { encryptFirst: true })), /Password-protected/);
    const bombZip = buildTestZip([{ name: 'bomb.json', data: Buffer.alloc(1.5 * 1024 * 1024, 0x41) }], { spoofUncompSize: 100 });
    assert.throws(() => zip.readZipTextEntries(bombZip), /suspicious compression ratio|maximum safe uncompressed size/i);

    // 2. MessagePack round-trip + DoS/pollution hardening
    const { MsgpackExt, unpackMsgpack } = msgpack;
    const sampleDoc = new MsgpackExt(20, {
        sections: new Map([[1, { type: 1, text: 'Rain taps the glass.', source: 0 }], [2, { type: 1, text: 'Hold the lantern.', source: 2 }]]),
        order: [1, 2],
        tags: new Set([1, 2]),
        when: new Date('2026-01-15T12:00:00Z'),
        undef: undefined,
    });
    const decoded = unpackMsgpack(packTestMsgpack(sampleDoc, MsgpackExt));
    assert.equal(decoded.value.sections.get(1).text, 'Rain taps the glass.');
    assert.throws(() => unpackMsgpack(new Uint8Array([0xdd, 0x7f, 0xff, 0xff, 0xff])), /exceeds safety limit/i);
    const deep = new Uint8Array(80).fill(0x91); deep[79] = 1;
    assert.throws(() => unpackMsgpack(deep), /nesting depth/i);
    const evilBytes = new Uint8Array([
        0xd4, 0x72, 0x40, 0x92,
        0xa4, ...new TextEncoder().encode('safe'),
        0xa9, ...new TextEncoder().encode('__proto__'),
        0xa2, ...new TextEncoder().encode('ok'),
        0x81, 0xa8, ...new TextEncoder().encode('polluted'), 0xc3,
    ]);
    const safeRec = unpackMsgpack(evilBytes);
    assert.equal(safeRec.safe, 'ok');
    assert.equal(({}).polluted, undefined);

    // 3. AI Dungeon: BOM + Notepad repair, Story Cards dedupe/hidden notes, Multiple Choice & Export Text
    const handEdited = '\uFEFF[{"keys": "Aldric, smith", "value": "Blacksmith,}", "title": "Aldric", "type": "NPC", "description": "Secret GM note",},][{"keys": "Aldric, smith", "value": "Blacksmith,}", "title": "Aldric dup", "type": "NPC", "description": "Secret GM note",}]';
    const parsedAid = common.parseLenientJson(handEdited);
    assert.equal(parsedAid.repaired, true);
    const aidBook = aid.convertAiDungeonCardsToBook(parsedAid.data, { makeSpeakerId: () => 'spk-1' });
    assert.equal(aidBook.stats.imported, 1);
    assert.equal(aidBook.book.entries['0'].depart_type, 'character');
    assert.equal(aidBook.book.entries['0'].depart_hidden, 'Secret GM note');

    const mcBundle = entry.inspectUpload({
        fileName: 'mc.json',
        text: JSON.stringify({
            title: 'Harbour',
            options: [
                { title: 'Smuggler', prompt: '${What is your name?} slips aboard.', storyCards: [{ keys: 'Dock', value: 'Foggy dock.', title: 'Dock', type: 'location' }] },
                { title: 'Watchman', prompt: '${What is your name?} patrols the pier.', aiInstructions: 'Keep strict tone.' },
            ],
        }),
    });
    assert.equal(mcBundle.kind, 'multiple-choice');
    const mcBuilt = entry.buildCommitItem(mcBundle.items[0], { optionPath: '0', placeholderValues: { 'What is your name?': 'Kestrel' } });
    assert.equal(mcBuilt.lines[1].mes, 'Kestrel slips aboard.');
    assert.equal(mcBuilt.book.entries['0'].comment, 'Dock');

    // 4. NovelAI: Lorebook v6 category-disable cascade, Scenario 3-syntax placeholders, Story V2 (sections + history fallback) & V1 chunking
    const naiLore = {
        lorebookVersion: 6,
        categories: [{ id: 'c-off', name: 'Draft', enabled: false }, { id: 'c-ch', name: 'Characters', enabled: true }],
        entries: [
            { id: '1', displayName: 'Vance', text: 'Captain Vance.', keys: ['Vance & bridge', 'Vance & helm'], enabled: true, category: 'c-ch', advancedConditions: [{ type: 'random', chance: 50 }] },
            { id: '2', displayName: 'Spire', text: 'Lightning spire.', keys: ['$ /storm\\s+spire/i'], enabled: true },
            { id: '3', displayName: 'Cut', text: 'Disabled by category.', keys: ['cut'], enabled: true, forceActivation: true, category: 'c-off' },
        ],
    };
    const naiBook = nai.convertNovelAiLorebookToBook(naiLore);
    assert.equal(naiBook.stats.imported, 3);
    assert.equal(naiBook.stats.disabledCount, 1);
    assert.deepEqual(naiBook.book.entries['0'].key, ['Vance']);
    assert.deepEqual(naiBook.book.entries['0'].keysecondary, ['bridge', 'helm']);
    assert.equal(naiBook.book.entries['0'].selectiveLogic, 0);
    assert.deepEqual(naiBook.book.entries['1'].key, ['/storm\\s+spire/i']);
    assert.equal(naiBook.book.entries['2'].disable, true);

    const naiScBundle = entry.inspectUpload({
        fileName: 'watch.scenario',
        text: JSON.stringify({
            scenarioVersion: 3,
            title: 'Harbor Watch',
            prompt: '%{name[Rowan]:Your name}\n\n${1#name} boards ${ship[Vesper]:Vessel}.',
            context: [{ text: '${name} serves on ${ship}.' }, { text: 'Mystery on ${ship}.' }],
            lorebook: { lorebookVersion: 4, entries: [{ id: 'a', displayName: '${ship}', text: '${ship} is fast.', keys: ['${ship}'], enabled: true }] },
        }),
    });
    const naiScBuilt = entry.buildCommitItem(naiScBundle.items[0], { placeholderValues: { name: 'Maren', ship: 'Albatross' } });
    assert.equal(naiScBuilt.lines[1].mes, 'Maren boards Albatross.');
    assert.equal(naiScBuilt.lines[0].chat_metadata.depart.essentials, 'Maren serves on Albatross.');
    assert.equal(naiScBuilt.book.entries['0'].comment, 'Albatross');

    // History-only V2 fallback via public inspectUpload -> buildCommitItem
    const histDoc = new MsgpackExt(20, {
        sections: new Map(),
        order: [],
        history: new MsgpackExt(30, {
            root: 1, current: 2,
            nodes: new Map([
                [1, new MsgpackExt(31, { id: 1, changes: new Map([[10, { type: 0, section: { type: 1, text: 'Hello world.', source: 0 }, after: 0 }]]) })],
                [2, new MsgpackExt(31, { id: 2, parent: 1, changes: new Map([[10, { type: 1, diff: new MsgpackExt(40, new MsgpackExt(41, { parts: [{ from: 6, delete: 'world', insert: 'harbor' }] })) }]]) })],
            ]),
        }),
        dirtySections: new Map([[11, { type: 0, section: { type: 1, text: 'Dirty tail.', source: 0 }, after: 10 }]]),
    });
    const histBundle = entry.inspectUpload({
        fileName: 'hist.story',
        text: JSON.stringify({
            storyContainerVersion: 1,
            metadata: { title: 'History Fallback' },
            content: { document: Buffer.from(packTestMsgpack(histDoc, MsgpackExt)).toString('base64') },
        }),
    });
    const histBuilt = entry.buildCommitItem(histBundle.items[0]);
    assert.equal(histBuilt.lines[1].mes, 'Hello harbor.\n\nDirty tail.');

    // 5. KoboldAI / KoboldAI Lite: all 4 modes, inline cleanup, `<|>` template, WI anti-keys, LZMA rejection, AI Dungeon disambiguation
    const inlineSaveBuilt = entry.buildCommitItem(entry.inspectUpload({
        fileName: 'clean.json',
        text: JSON.stringify({
            gamestarted: true,
            prompt: 'A.[<|h|img|h|>] <think>x</think>',
            actions: ['B.[<|note|>]<t2i>y</t2i>'],
            authorsnote: 'Noir',
            anotetemplate: '[Style: <|>]',
            savedsettings: { opmode: 1 },
        }),
    }).items[0]);
    assert.equal(inlineSaveBuilt.lines[1].mes, 'A. B.');
    assert.equal(inlineSaveBuilt.lines[0].chat_metadata.note_prompt, '[Style: Noir]');

    const chatBuilt = entry.buildCommitItem(entry.inspectUpload({
        fileName: 'chat.json',
        text: JSON.stringify({
            gamestarted: true,
            prompt: '{{char}}: Welcome, {{user}}.\nStay warm.\n',
            actions: ['Rowan: Any news?\n', 'Tessa: The beacon is dark.'],
            savedsettings: { opmode: 3, chatname: 'Rowan', chatopponent: 'Bram||$||Tessa' },
        }),
    }).items[0]);
    assert.equal(chatBuilt.lines[1].mes, 'Bram: Welcome, Rowan.\nStay warm.');
    assert.equal(chatBuilt.lines[2].mes, '> You say "Any news?"');
    assert.ok(parseSayLine(chatBuilt.lines[2].mes));
    assert.equal(chatBuilt.lines[3].mes, 'Tessa: The beacon is dark.');

    const instBuilt = entry.buildCommitItem(entry.inspectUpload({
        fileName: 'inst.json',
        text: JSON.stringify({
            gamestarted: true,
            prompt: '{{[INPUT]}}Describe pier.{{[INPUT_END]}}\n{{[OUTPUT]}}\n',
            actions: ['Stone pier.{{[OUTPUT_END]}}\n### User:\nLook east.\n### Assistant:\nA sail.'],
            savedsettings: { opmode: 4, instruct_starttag: '### User:\\n', instruct_endtag: '### Assistant:\\n', raw_instruct_tags: true },
        }),
    }).items[0]);
    assert.equal(instBuilt.lines[1].mes, '> Describe pier.');
    assert.equal(instBuilt.lines[2].mes, 'Stone pier.');
    assert.equal(instBuilt.lines[3].mes, '> Look east.');
    assert.equal(instBuilt.lines[4].mes, 'A sail.');

    // Disambiguation: AI Dungeon Scenario with `actions: []` stays AI Dungeon!
    const aidDisamb = entry.inspectUpload({
        fileName: 'castle.json',
        text: JSON.stringify({ title: 'Castle', prompt: 'Gates open.', actions: [], storyCards: [{ keys: 'Gate', value: 'Iron.', title: 'Gate' }] }),
    });
    assert.equal(aidDisamb.source, 'aidungeon');

    // LZMA backup rejected cleanly
    assert.throws(() => entry.inspectUpload({ fileName: 'b.json', text: JSON.stringify({ format: 'koboldai-lite-browser-backup', kcpp_lzma_b64: 'XQAA' }) }), /Save \/ Export Story/i);

    // 6. Standalone add-on UI XSS escaping, KoboldAI toggles & Try lock
    let lastHtml = '';
    const listeners = new Map();
    const fakeBody = {
        get innerHTML() { return lastHtml; },
        set innerHTML(v) { lastHtml = String(v); listeners.clear(); },
        querySelector: (sel) => ({ addEventListener: (ev, fn) => listeners.set(`${sel}:${ev}`, fn), value: '' }),
        querySelectorAll: () => [],
    };
    const titleEl = { textContent: '' };
    let committed = null;
    ui.renderExternalPreviewView({
        bodyEl: fakeBody, titleEl, html, raw, setHtml,
        preview: {
            source: 'koboldai', kind: 'koboldai-lite', fileName: 't.json', warnings: ['<img src=x onerror=alert(1)>'],
            items: [{ index: 0, source: 'koboldai', kind: 'koboldai-lite', title: '<script>x</script> Tavern', modeLabel: 'Chat', chatName: 'Rowan', chatOpponents: ['Bram'], passageCount: 2, cardCount: 1, disabledCardCount: 1, hasPersonalNotes: true, placeholders: [], options: [], warnings: [] }],
        },
        characters: [{ avatar: 'Depart Narrator.png', name: 'Depart Narrator' }],
        defaultPlayerName: 'Kestrel',
        isTry: false,
        onCommit: async (r) => { committed = r; },
    });
    assert.equal(titleEl.textContent, 'Import from KoboldAI');
    assert.equal(lastHtml.includes('<script>x</script>'), false);
    assert.equal(lastHtml.includes('<img src=x onerror=alert(1)>'), false);
    assert.match(lastHtml, /KoboldAI Lite Save \(Chat\)/);
    await listeners.get('#btnExtCommit:click')?.();
    assert.equal(committed.selections[0].playerName, 'Rowan');
});

test('End-to-end real Importers add-on install from packed .tgz -> AI Dungeon, NovelAI PNG/V2, KoboldAI .kaistory -> build-prompt & tidyStories', { skip: !HAS_ADDON_SRC }, async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-real-addon-'));
    const tmpData = path.join(tmpRoot, 'data');
    const tmpApp = path.join(tmpRoot, 'app');
    fs.mkdirSync(tmpData, { recursive: true });
    fs.mkdirSync(tmpApp, { recursive: true });

    // Pack REAL `addons-src/importers/` exactly as `scripts/build_release.mjs` does!
    const manifest = JSON.parse(fs.readFileSync(path.join(ADDON_SRC, 'addon.json'), 'utf8'));
    const assetName = `depart-importers-${manifest.version}.tgz`;
    const tgzPath = path.join(tmpRoot, assetName);
    const tarRes = spawnSync('tar', ['-czf', tgzPath, '-C', path.dirname(ADDON_SRC), 'importers'], { encoding: 'utf8' });
    assert.equal(tarRes.status, 0, tarRes.stderr);
    const gzBuf = fs.readFileSync(tgzPath);
    const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');

    const dlUrl = `https://github.com/j2k3k/depart/releases/download/v${manifest.version}/${assetName}`;
    const shaUrl = `${dlUrl}.sha256`;
    const mockFetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/releases/latest')) {
            return new Response(JSON.stringify({
                tag_name: `v${manifest.version}`, draft: false,
                assets: [
                    { name: assetName, browser_download_url: dlUrl },
                    { name: `${assetName}.sha256`, browser_download_url: shaUrl },
                ],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u === shaUrl) return new Response(`${sha256}  ${assetName}\n`, { status: 200 });
        if (u === dlUrl) return new Response(gzBuf, { status: 200 });
        return new Response('not found', { status: 404 });
    };

    const srv = await createDepartServer({
        port: 0, dataRoot: tmpData, addonsProjectRoot: tmpApp, addonFetch: mockFetch, disableRelay: true, log: () => {},
    });
    const port = await srv.listen();
    t.after(async () => {
        await srv.close();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    const post = async (p, body, headers = {}) => {
        const res = await fetch(`${base}${p}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
    };

    // Install real add-on via HTTP endpoint
    const inst = await post('/api/addons/importers/install', {});
    assert.equal(inst.status, 200);
    assert.equal(inst.data.installed, true);

    // 1. `/api/import/book` auto-detects AI Dungeon, NovelAI `.lorebook`, and KoboldAI `world_info` while rejecting `{ entries: [] }`!
    assert.equal((await post('/api/import/book', { name: 'Bad', data: { entries: [] } })).status, 400);
    assert.equal((await post('/api/import/book', { name: 'AID', data: '[{"keys":"Garrick","value":"Guard.","title":"Garrick"}]' })).data.format, 'aidungeon');
    assert.equal((await post('/api/import/book', { name: 'NAI', data: JSON.stringify({ lorebookVersion: 5, entries: [{ id: '1', displayName: 'Beacon', text: 'Bright.', keys: ['beacon'], enabled: true }] }) })).data.format, 'novelai');
    assert.equal((await post('/api/import/book', { name: 'world_info', data: JSON.stringify([{ key: 'wharf', content: 'Timber wharf.', comment: 'Wharf' }]) })).data.format, 'koboldai');

    // 2. NovelAI PNG `naidata` works & V2 `chara` PNG redirects cleanly
    const naidataPng = buildTestPngWithText('naidata', Buffer.from(JSON.stringify({ lorebookVersion: 5, entries: [{ id: '1', displayName: 'Compass', text: 'Brass.', keys: ['compass'], enabled: true }] })).toString('base64'));
    const pngPrev = await post('/api/import/external/preview', { fileName: 'c.png', contentBase64: naidataPng.toString('base64') });
    assert.equal(pngPrev.status, 200);
    assert.equal(pngPrev.data.kind, 'novelai-png-lorebook');

    const charaRes = await post('/api/import/external/preview', { fileName: 'b.png', contentBase64: writePngCard({ name: 'Bram', description: 'Keeper.' }).toString('base64') });
    assert.equal(charaRes.status, 400);
    assert.match(charaRes.data.error, /Import Character Card/i);

    // 3. NovelAI Editor V2 `.story` with `/regex/` + `A & B` + disabled category -> build-prompt
    const { MsgpackExt } = await loadSrc('lib/msgpack-unpack.mjs');
    const v2Doc = new MsgpackExt(20, {
        sections: new Map([
            [1, { type: 1, text: 'The Storm Spire crackles above the bridge as Vance watches.', source: 0 }],
            [2, { type: 1, text: 'Hold the lantern higher.', source: 2 }],
        ]),
        order: [1, 2],
        dirtySections: new Map(),
    });
    const naiStoryText = JSON.stringify({
        storyContainerVersion: 1,
        metadata: { title: 'Spire Watch', isTA: true },
        content: {
            document: Buffer.from(packTestMsgpack(v2Doc, MsgpackExt)).toString('base64'),
            context: [{ text: 'Coastal patrol.' }, { text: 'Stormy noir.' }],
            lorebook: {
                lorebookVersion: 5,
                categories: [{ id: 'off', name: 'Draft', enabled: false }],
                entries: [
                    { id: '1', displayName: 'Spire', text: 'Copper lightning coils.', keys: ['$ /storm\\s+spire/i'], enabled: true },
                    { id: '2', displayName: 'Vance', text: 'Vance commands the bridge.', keys: ['Vance & bridge'], enabled: true },
                    { id: '3', displayName: 'Hidden', text: 'MUST_STAY_DISABLED', keys: ['bridge'], enabled: true, forceActivation: true, category: 'off' },
                ],
            },
        },
    });
    const naiComm = await post('/api/import/external/commit', { fileName: 'spire.story', text: naiStoryText, selections: [{ itemIndex: 0, playerName: 'Kestrel' }] });
    assert.equal(naiComm.status, 200);
    const naiBuilt = await post('/api/depart/build-prompt', { avatar: 'Depart Narrator.png', file: 'Spire Watch' });
    assert.match(naiBuilt.data.params.prompt, /Copper lightning coils/);
    assert.match(naiBuilt.data.params.prompt, /Vance commands the bridge/);
    assert.match(naiBuilt.data.params.prompt, /> You say "Hold the lantern higher\."/);
    assert.equal(naiBuilt.data.params.prompt.includes('MUST_STAY_DISABLED'), false);

    // 4. KoboldAI `.kaistory` ZIP -> duplicate safe `(2)` + `build-prompt` + `tidyStories` + Try-marker 409!
    const kaistoryBuf = buildTestZip([{
        name: 'story.json',
        data: JSON.stringify({
            file_version: 2,
            title: 'Iron Harbor',
            prompt: 'You step onto the iron pier.\n',
            actions: { actions: { 0: { 'Selected Text': '> inspect the lantern\n' }, 1: { 'Selected Text': 'Vance waves from the deck.' } } },
            memory: 'Silent harbor investigation.',
            authornote: 'Maritime suspense.',
            savedsettings: { opmode: 2 },
            worldinfo_v2: {
                entries: {
                    0: { key: ['Vance'], keysecondary: ['deck'], selective: true, content: 'Vance carries a brass spyglass.', comment: 'Vance', widisabled: false },
                    1: { key: ['pier'], content: 'KAI_DISABLED_SECRET', comment: 'Off', widisabled: true },
                },
            },
        }),
    }]);
    const ks1 = await post('/api/import/external/commit', { fileName: 'iron.kaistory', contentBase64: kaistoryBuf.toString('base64'), selections: [{ itemIndex: 0, playerName: 'Kestrel' }] });
    assert.equal(ks1.status, 200);
    assert.equal(ks1.data.stories[0].file, 'Iron Harbor');
    assert.equal(ks1.data.stories[0].bookName, 'Chat Book Iron Harbor');

    const ks2 = await post('/api/import/external/commit', { fileName: 'iron.kaistory', contentBase64: kaistoryBuf.toString('base64'), selections: [{ itemIndex: 0, playerName: 'Kestrel' }] });
    assert.equal(ks2.status, 200);
    assert.equal(ks2.data.stories[0].file, 'Iron Harbor (2)');

    const ksBuilt = await post('/api/depart/build-prompt', { avatar: 'Depart Narrator.png', file: 'Iron Harbor' });
    assert.match(ksBuilt.data.params.prompt, /Vance carries a brass spyglass/);
    assert.equal(ksBuilt.data.params.prompt.includes('KAI_DISABLED_SECRET'), false);

    const bound = await bookBoundToStory(srv.userDirs, 'Chat Book Iron Harbor');
    assert.equal(bound.bound, true);
    const tidyState = { storyBooks: new Map() };
    const t0 = Date.now();
    await tidyStories(srv.userDirs, tidyState, { memory: { all: () => [] }, sanitize: s => s, isPathUnderParent: () => true, now: t0, newGraceMs: 1000, goneGraceMs: 1000 });
    const tidyRes = await tidyStories(srv.userDirs, tidyState, { memory: { all: () => [] }, sanitize: s => s, isPathUnderParent: () => true, now: t0 + 5000, newGraceMs: 1000, goneGraceMs: 1000 });
    assert.equal(tidyRes.books, 0);

    // Try-marker injection rejected fail-closed with HTTP 409
    const mal = await post('/api/import/external/commit', { fileName: 'bad.json', text: JSON.stringify({ title: 'Bad', prompt: '/api/relay/memory/1234567890abcdef/p.jpg' }) });
    assert.equal(mal.status, 409);
});
