/**
 * Depart Core Optional Add-on Manager & Route Security Tests.
 *
 * Runs cleanly even inside an unpacked core release tarball (zero dependency on `addons-src/`).
 * Verifies:
 *  - Offline-by-default status (zero GitHub calls unless explicitly triggered by admin)
 *  - Mandatory SHA-256 verification (missing hash & tampered tarball rejected fail-closed)
 *  - Strict GitHub repo-scoped URL policy (untrusted external download URLs rejected)
 *  - Tar-Slip & invalid manifest rejection
 *  - Non-admin Gate member HTTP 403 block + Try HTTP 409 block on install & remove
 *  - Zero-restart live install -> ui.js serving -> external preview/commit -> clean removal
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createDepartServer } from '../server/app.mjs';
import { signGateIdentity } from '../server/gate/identity.mjs';
import { getImportersAddonStatus, installImportersAddon, removeImportersAddon } from '../server/addons.mjs';

/** Minimal pure-Node USTAR `.tar.gz` builder for synthetic add-on archives. */
function buildTarGz(entries) {
    const blocks = [];
    for (const ent of entries) {
        const data = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data ?? ''), 'utf8');
        const header = Buffer.alloc(512, 0);
        header.write(ent.name, 0, 100, 'utf8');
        header.write('0000644\0', 100, 8, 'ascii');
        header.write('0000000\0', 108, 8, 'ascii');
        header.write('0000000\0', 116, 8, 'ascii');
        header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
        header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
        header.fill(0x20, 148, 156);
        header[156] = 0x30; // regular file
        header.write('ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += header[i];
        header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
        blocks.push(header);
        if (data.length > 0) {
            blocks.push(data);
            const pad = (512 - (data.length % 512)) % 512;
            if (pad) blocks.push(Buffer.alloc(pad, 0));
        }
    }
    blocks.push(Buffer.alloc(1024, 0));
    return zlib.gzipSync(Buffer.concat(blocks));
}

function makeMockAddonArchive({ version = '0.1.9', id = 'importers', evilPath = '' } = {}) {
    const entries = [
        {
            name: 'importers/addon.json',
            data: JSON.stringify({ id, name: 'Mock Importers', version, entry: 'index.mjs', uiEntry: 'ui.js', formats: ['Mock'] }),
        },
        {
            name: 'importers/index.mjs',
            data: `export const LIMITS = { maxBatchItems: 25, maxCardsPerBook: 100, maxPassagesPerStory: 1000 };
export function inspectUpload({ fileName, text }) {
  const obj = JSON.parse(text);
  return {
    source: 'mock', kind: 'mock-story', fileName, skippedBinaryCount: 0, warnings: [],
    items: [{ title: obj.title, text: obj.text }],
    summaries: [{ index: 0, source: 'mock', kind: 'mock-story', isCardsOnly: false, title: obj.title, passageCount: 1, cardCount: 0, placeholders: [], options: [], warnings: [] }],
  };
}
export function buildCommitItem(item, { title, playerName, narratorName, makeIntegrity, nowIso, nowMs }) {
  return {
    kind: 'story',
    title: title || item.title,
    lines: [
      { user_name: playerName, character_name: narratorName, chat_metadata: { integrity: makeIntegrity(), note_prompt: '', note_depth: 4, note_role: 0, depart: { title: title || item.title, playerName, playerLooks: '', essentials: '', storySummary: '', isolate: true, extraBooks: [], worldRules: null, memories: [], factEdits: [], lastPlayedAt: nowMs } } },
      { name: narratorName, is_user: false, is_system: false, send_date: nowIso, mes: item.text, swipe_id: 0, swipes: [item.text] },
    ],
    book: null,
    warnings: [],
  };
}
export function convertStandaloneBook() { return null; }
`,
        },
        {
            name: 'importers/ui.js',
            data: 'export function renderExternalPreviewView() { return "mock-ui"; }\n',
        },
    ];
    if (evilPath) entries.push({ name: evilPath, data: 'evil' });
    const gz = buildTarGz(entries);
    const sha256 = crypto.createHash('sha256').update(gz).digest('hex');
    return { gz, sha256, assetName: `depart-importers-${version}.tgz` };
}

function makeMockGitHubFetch({ gz, sha256, assetName, downloadUrlOverride = '', omitSha = false, badSha = false }) {
    const dlUrl = downloadUrlOverride || `https://github.com/j2k3k/depart/releases/download/v0.1.9/${assetName}`;
    const shaUrl = `https://github.com/j2k3k/depart/releases/download/v0.1.9/${assetName}.sha256`;
    return async (url) => {
        const u = String(url);
        if (u.endsWith('/releases/latest')) {
            const assets = [{ name: assetName, browser_download_url: dlUrl }];
            if (!omitSha) assets.push({ name: `${assetName}.sha256`, browser_download_url: shaUrl });
            return new Response(JSON.stringify({ tag_name: 'v0.1.9', draft: false, assets }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }
        if (u === shaUrl) {
            const hash = badSha ? '0'.repeat(64) : sha256;
            return new Response(`${hash}  ${assetName}\n`, { status: 200, headers: { 'Content-Type': 'text/plain' } });
        }
        if (u === dlUrl) {
            return new Response(gz, { status: 200, headers: { 'Content-Type': 'application/gzip' } });
        }
        return new Response('not found', { status: 404 });
    };
}

test('Add-on manager security: SHA-256 verification, repo scoping, Tar-Slip, and invalid manifest fail closed', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-addon-sec-'));
    try {
        assert.equal(getImportersAddonStatus(tmpRoot).installed, false);

        const good = makeMockAddonArchive();
        // 1. Missing SHA-256 rejected
        await assert.rejects(
            () => installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch({ ...good, omitSha: true }) }),
            /without a valid SHA-256 checksum/i,
        );
        // 2. Tampered / mismatched SHA-256 rejected
        await assert.rejects(
            () => installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch({ ...good, badSha: true }) }),
            /checksum mismatch/i,
        );
        // 3. Untrusted external host URL rejected
        await assert.rejects(
            () => installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch({ ...good, downloadUrlOverride: 'https://evil.example/depart-importers-0.1.9.tgz' }) }),
            /trusted|Refusing/i,
        );
        // 4. Different GitHub repo URL rejected
        await assert.rejects(
            () => installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch({ ...good, downloadUrlOverride: 'https://github.com/other/repo/releases/download/v1/depart-importers-0.1.9.tgz' }) }),
            /outside configured GitHub repository/i,
        );
        // 5. Tar-Slip path traversal rejected
        const slip = makeMockAddonArchive({ evilPath: '../escape.js' });
        await assert.rejects(
            () => installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch(slip) }),
            /unsafe path traversal/i,
        );
        // 6. Wrong addon id rejected
        const wrongId = makeMockAddonArchive({ id: 'something-else' });
        await assert.rejects(
            () => installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch(wrongId) }),
            /does not contain a valid Depart Importers add-on/i,
        );
        // 7. Bounded-body overflow on checksum stream cancels reader and fails closed
        let shaStreamCancelled = false;
        await assert.rejects(
            () => installImportersAddon(tmpRoot, {
                fetchImpl: async (url) => {
                    const u = String(url);
                    if (u.endsWith('/releases/latest')) {
                        return new Response(JSON.stringify({
                            tag_name: 'v0.1.9',
                            draft: false,
                            assets: [
                                { name: good.assetName, browser_download_url: `https://github.com/j2k3k/depart/releases/download/v0.1.9/${good.assetName}` },
                                { name: `${good.assetName}.sha256`, browser_download_url: `https://github.com/j2k3k/depart/releases/download/v0.1.9/${good.assetName}.sha256` },
                            ],
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    let count = 0;
                    const stream = new ReadableStream({
                        pull(controller) {
                            count++;
                            if (count > 8) { controller.close(); return; }
                            controller.enqueue(Buffer.alloc(2048, 0x30));
                        },
                        cancel() { shaStreamCancelled = true; },
                    });
                    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/plain' } });
                },
            }),
            /Download exceeds size limit/i,
        );
        assert.equal(shaStreamCancelled, true, 'oversized addon .sha256 stream must cancel reader');
        assert.equal(getImportersAddonStatus(tmpRoot).installed, false, 'failed installs must leave clean uninstalled state');

        // 8. Valid SHA-256 install + remove
        const installed = await installImportersAddon(tmpRoot, { fetchImpl: makeMockGitHubFetch(good) });
        assert.equal(installed.installed, true);
        assert.equal(installed.version, '0.1.9');
        const removed = removeImportersAddon(tmpRoot);
        assert.equal(removed.installed, false);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('Add-on HTTP lifecycle: offline default, member 403, Try 409, zero-restart install -> preview/commit -> remove', async (t) => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-addon-data-'));
    const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-addon-app-'));
    const good = makeMockAddonArchive();
    const gateSecret = crypto.randomBytes(32).toString('hex');

    const srv = await createDepartServer({
        port: 0,
        dataRoot: tmpData,
        addonsProjectRoot: tmpApp,
        addonFetch: makeMockGitHubFetch(good),
        gateProxySecret: gateSecret,
        disableRelay: true,
        log: () => {},
    });
    const port = await srv.listen();
    t.after(async () => {
        await srv.close();
        fs.rmSync(tmpData, { recursive: true, force: true });
        fs.rmSync(tmpApp, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    const reqJson = async (method, p, body = undefined, headers = {}) => {
        const res = await fetch(`${base}${p}`, {
            method,
            headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, headers: res.headers, text: await res.text() };
    };

    // 1. Default uninstalled state (offline)
    const st0 = await reqJson('GET', '/api/addons/importers/status');
    assert.equal(st0.status, 200);
    assert.equal(JSON.parse(st0.text).installed, false);
    assert.equal(JSON.parse(st0.text).canManage, true);

    const ui0 = await reqJson('GET', '/api/addons/importers/ui.js');
    assert.equal(ui0.status, 404);

    const prev0 = await reqJson('POST', '/api/import/external/preview', { fileName: 'a.json', text: '{}' });
    assert.equal(prev0.status, 404);
    assert.equal(JSON.parse(prev0.text).code, 'addon-not-installed');

    // 2. Gate member cannot install or remove (HTTP 403), but can check status (`canManage: false`)
    const memberHeaders = (method, p) => {
        const hdrs = {
            host: '127.0.0.1:' + port,
            origin: `https://127.0.0.1:${port}`,
            'x-depart-account-id': 'acct-member-1',
            'x-depart-user': 'member-alice',
            'x-depart-role': 'member',
            'x-depart-username': 'alice',
            'x-depart-gate-fresh': '1',
            'x-depart-account': 'member-alice',
        };
        hdrs['x-depart-gate-auth'] = signGateIdentity({
            secret: gateSecret,
            method,
            originalUrl: p,
            accountId: hdrs['x-depart-account-id'],
            handle: hdrs['x-depart-user'],
            role: hdrs['x-depart-role'],
            username: hdrs['x-depart-username'],
            fresh: hdrs['x-depart-gate-fresh'],
        });
        return hdrs;
    };
    const memStatus = await reqJson('GET', '/api/addons/importers/status', undefined, memberHeaders('GET', '/api/addons/importers/status'));
    assert.equal(memStatus.status, 200);
    assert.equal(JSON.parse(memStatus.text).canManage, false);

    const memInstall = await reqJson('POST', '/api/addons/importers/install', {}, memberHeaders('POST', '/api/addons/importers/install'));
    assert.equal(memInstall.status, 403);

    // 3. Try mode blocks install & delete with HTTP 409
    const tryInst = await reqJson('POST', '/api/addons/importers/install', {}, { 'X-Depart-Try': '1' });
    assert.equal(tryInst.status, 409);

    // 4. Admin installs live from mock GitHub -> works immediately with zero restart!
    const inst = await reqJson('POST', '/api/addons/importers/install', {});
    assert.equal(inst.status, 200);
    assert.equal(JSON.parse(inst.text).installed, true);
    assert.equal(JSON.parse(inst.text).version, '0.1.9');

    const ui1 = await reqJson('GET', '/api/addons/importers/ui.js');
    assert.equal(ui1.status, 200);
    assert.match(ui1.headers.get('content-type') || '', /application\/javascript/);
    assert.match(ui1.text, /renderExternalPreviewView/);

    const payload = { fileName: 'harbor.json', text: JSON.stringify({ title: 'Mock Harbor', text: 'Lantern light over calm water.' }) };
    const prev1 = await reqJson('POST', '/api/import/external/preview', payload);
    assert.equal(prev1.status, 200);
    assert.equal(JSON.parse(prev1.text).items[0].title, 'Mock Harbor');

    const comm1 = await reqJson('POST', '/api/import/external/commit', { ...payload, selections: [{ itemIndex: 0, playerName: 'Kestrel' }] });
    assert.equal(comm1.status, 200);
    assert.equal(JSON.parse(comm1.text).stories[0].file, 'Mock Harbor');

    // 5. Try blocks removal; normal admin removal cleans up immediately
    const tryDel = await reqJson('DELETE', '/api/addons/importers', undefined, { 'X-Depart-Try': '1' });
    assert.equal(tryDel.status, 409);

    const del = await reqJson('DELETE', '/api/addons/importers');
    assert.equal(del.status, 200);
    assert.equal(JSON.parse(del.text).installed, false);

    const prevAfter = await reqJson('POST', '/api/import/external/preview', payload);
    assert.equal(prevAfter.status, 404);
});

test('B-CORE-1: addon .sha256 parser matches named asset over unnamed lines and sweeps stale .depart-addon-tmp-* dirs', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-addon-bcore1-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-addon-bcore1-out-'));
    t.after(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const good = makeMockAddonArchive();
    const dlUrl = `https://github.com/j2k3k/depart/releases/download/v0.1.9/${good.assetName}`;
    const shaUrl = `https://github.com/j2k3k/depart/releases/download/v0.1.9/${good.assetName}.sha256`;

    const makeCustomShaFetch = (shaBody) => async (url) => {
        const u = String(url);
        if (u.endsWith('/releases/latest')) {
            return new Response(JSON.stringify({
                tag_name: 'v0.1.9',
                draft: false,
                assets: [
                    { name: good.assetName, browser_download_url: dlUrl },
                    { name: `${good.assetName}.sha256`, browser_download_url: shaUrl },
                ],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u === shaUrl) {
            return new Response(shaBody, { status: 200, headers: { 'Content-Type': 'text/plain' } });
        }
        if (u === dlUrl) {
            return new Response(good.gz, { status: 200, headers: { 'Content-Type': 'application/gzip' } });
        }
        return new Response('not found', { status: 404 });
    };

    // 1. Ambiguous unnamed hash + unrelated named file must fail closed (never accept unnamed shadow line)
    await assert.rejects(
        () => installImportersAddon(tmpRoot, {
            fetchImpl: makeCustomShaFetch(`${good.sha256}\n${'f'.repeat(64)}  unrelated-asset.tgz\n`),
        }),
        /without a valid SHA-256 checksum/i,
    );

    // 2. Stale .depart-addon-tmp-* dir (from a crashed install) must be swept while fresh dir & symlinks survive
    const staleAddonDir = path.join(tmpRoot, '.depart-addon-tmp-crashed1');
    const freshAddonDir = path.join(tmpRoot, '.depart-addon-tmp-active1');
    const symAddonDir = path.join(tmpRoot, '.depart-addon-tmp-sym1');
    fs.mkdirSync(staleAddonDir, { recursive: true });
    fs.mkdirSync(freshAddonDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'safe');
    fs.symlinkSync(outsideDir, symAddonDir);
    const oldTime = new Date(Date.now() - (2 * 60 * 60 * 1000));
    fs.utimesSync(staleAddonDir, oldTime, oldTime);

    // 3. Unnamed line BEFORE named `depart-importers-*.tgz` line must NOT shadow the named asset digest
    const installed = await installImportersAddon(tmpRoot, {
        fetchImpl: makeCustomShaFetch(`${'a'.repeat(64)}\n${good.sha256}  ${good.assetName}\n`),
    });
    assert.equal(installed.installed, true);
    assert.equal(installed.version, '0.1.9');
    assert.equal(fs.existsSync(staleAddonDir), false, 'stale .depart-addon-tmp-* dir must be swept on install');
    assert.equal(fs.existsSync(freshAddonDir), true, 'fresh .depart-addon-tmp-* dir must not be swept');
    assert.equal(fs.existsSync(path.join(outsideDir, 'keep.txt')), true, 'symlink target must never be deleted');
});
