import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
    assertTrustedUpdateUrl, applyUpdate, checkForUpdates, compareSemver,
    extractTarGzSafe, fetchTrusted, parseGitHubRepo, PublicUpdateError, readInstalledState, writeInstalledState,
} from '../server/updater.mjs';
import { fetchJsonQuiet } from '../server/util.mjs';
import { fetchTrustedHttps } from '../server/security/boundary.mjs';
import { isLongStreamPath } from '../server/gate/http-utils.mjs';
import { isRelayBusy } from '../server/setup-probe.mjs';
import { createDepartServer } from '../server/app.mjs';
import { renderPatchNotesHtml } from '../web/js/update-ui.js';
import { createStore } from '../web/js/store.js';
import { renderAiTab } from '../web/js/tools-ai.js';

function gateReq(port, method, pathname, headers, body = null) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* ignore */ }
                resolve({ status: res.statusCode, json, text });
            });
        });
        req.on('error', reject);
        if (body !== null) req.write(body);
        req.end();
    });
}

function makeTarHeader({ name, size = 0, mode = 0o644, typeflag = '0', linkname = '' }) {
    const oct = (buf, off, len, v) => { buf.write(v.toString(8).padStart(len - 1, '0'), off, len - 1, 'ascii'); buf[off + len - 1] = 0; };
    const h = Buffer.alloc(512, 0);
    h.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    oct(h, 100, 8, mode); oct(h, 108, 8, 0); oct(h, 116, 8, 0); oct(h, 124, 12, size); oct(h, 136, 12, 0);
    h.fill(0x20, 148, 156); h[156] = typeflag.charCodeAt(0);
    if (linkname) h.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname)), 'utf8');
    h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
    let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
    oct(h, 148, 7, sum); h[155] = 0x20;
    return h;
}

function buildTarGz(entries, paxComment = '', { rawTrailerEntries = [] } = {}) {
    const pushData = (chunks, buf) => { chunks.push(buf); const p = (512 - (buf.length % 512)) % 512; if (p) chunks.push(Buffer.alloc(p, 0)); };
    const appendEntry = (chunks, e) => {
        const data = e.content !== undefined ? Buffer.from(String(e.content), 'utf8') : Buffer.alloc(0);
        const typeflag = e.typeflag || (e.dir ? '5' : '0');
        const size = (typeflag === '0' || typeflag === 'x' || typeflag === 'g' || typeflag === 'L') ? data.length : (e.size || 0);
        chunks.push(makeTarHeader({ name: e.name, size, mode: e.mode ?? (typeflag === '5' ? 0o755 : 0o644), typeflag, linkname: e.linkname }));
        if (data.length) pushData(chunks, data);
    };
    const chunks = [];
    if (paxComment) {
        const line = `comment=${paxComment}\n`;
        let n = Buffer.byteLength(line) + 2;
        while (n !== Buffer.byteLength(`${n} ${line}`)) n = Buffer.byteLength(`${n} ${line}`);
        const rec = Buffer.from(`${n} ${line}`, 'utf8');
        chunks.push(makeTarHeader({ name: 'pax_global_header', size: rec.length, typeflag: 'g' }));
        pushData(chunks, rec);
    }
    for (const e of entries) appendEntry(chunks, e);
    chunks.push(Buffer.alloc(1024, 0));
    for (const e of rawTrailerEntries) appendEntry(chunks, e);
    return zlib.gzipSync(Buffer.concat(chunks));
}

function makeFakeInstall(dir, { version = '0.1.0', commit = '', withGit = false } = {}) {
    for (const d of ['bin', 'server', 'shared', 'web', 'scripts', 'data', 'models', '.runtime/node', 'node_modules/keep-dep']) {
        fs.mkdirSync(path.join(dir, d), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'depart', version }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'depart', version, lockfileVersion: 3 }));
    fs.writeFileSync(path.join(dir, 'bin/depart.mjs'), `// old ${version}\n`);
    fs.writeFileSync(path.join(dir, 'server/index.mjs'), `// old ${version}\n`);
    fs.writeFileSync(path.join(dir, 'shared/ok.js'), `export const v = '${version}';\n`);
    fs.writeFileSync(path.join(dir, 'scripts/Start_Depart.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(dir, 'web/index.html'), `<title>${version}</title>`);
    fs.writeFileSync(path.join(dir, 'node_modules/keep-dep/index.js'), 'export const kept = true;\n');
    fs.writeFileSync(path.join(dir, 'data/story.jsonl'), '{"mes":"keep me"}\n');
    fs.writeFileSync(path.join(dir, 'models/test.gguf'), 'GGUF');
    fs.writeFileSync(path.join(dir, 'config.local.json'), JSON.stringify({ port: 8000, defaults: { playerName: 'Aria' } }));
    if (commit) writeInstalledState(dir, { version, commit, ref: 'main' });
    if (withGit) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
}

function makeUpdateTar({ version = '0.2.0', commit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', lockExtra = '', omitLock = false } = {}) {
    const r = `depart-${commit.slice(0, 7)}`;
    const entries = [
        { name: `${r}/`, dir: true },
        { name: `${r}/package.json`, content: JSON.stringify({ name: 'depart', version }) },
        ...(!omitLock ? [{ name: `${r}/package-lock.json`, content: JSON.stringify({ name: 'depart', version: lockExtra ? version : '0.1.0', lockfileVersion: 3, ...(lockExtra ? { lockExtra } : {}) }) }] : []),
        { name: `${r}/bin/depart.mjs`, content: `// new ${version}\n`, mode: 0o755 },
        { name: `${r}/server/index.mjs`, content: `// new ${version}\n` },
        { name: `${r}/shared/ok.js`, content: `export const v = '${version}';\n` },
        { name: `${r}/scripts/Start_Depart.sh`, content: '#!/bin/sh\n', mode: 0o755 },
        { name: `${r}/web/index.html`, content: `<title>${version}</title>` },
    ];
    return buildTarGz(entries, commit);
}

test('updater primitives: host allowlist, semver 2.0.0, XSS/ReDoS-safe patch notes, and Tar hardening', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-tar-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    assert.equal(parseGitHubRepo('https://github.com/j2k3k/depart').repo, 'depart');
    assert.throws(() => parseGitHubRepo('https://evil.example/a/b'), /github\.com/);
    assert.throws(() => parseGitHubRepo('https://github.com/j2k3k/..git'), /match/);
    assert.throws(() => parseGitHubRepo('https://github.com/j2k3k/.git'), /match/);
    assert.throws(() => parseGitHubRepo('https://github.com/j2k3k/depart/extra'), /match/);
    assert.ok(assertTrustedUpdateUrl('https://codeload.github.com/j2k3k/depart/tar.gz/main'));
    assert.throws(() => assertTrustedUpdateUrl('http://github.com/j2k3k/depart'), /HTTPS/);
    assert.throws(() => assertTrustedUpdateUrl('https://evil.example/depart.tgz'), /untrusted/);
    assert.throws(() => assertTrustedUpdateUrl('https://github.com./j2k3k/depart'), /untrusted|invalid/i);
    assert.throws(() => assertTrustedUpdateUrl('https://user:pw@github.com/j2k3k/depart'), /credentials|port/i);

    assert.equal(compareSemver('0.2.0', '0.1.0'), 1);
    assert.equal(compareSemver('v0.1.0+build.42', '0.1.0'), 0);
    assert.equal(compareSemver('0.2.0', '0.2.0-beta.1'), 1);
    assert.equal(compareSemver('1.0.0-rc.10', '1.0.0-rc.2'), 1);
    assert.equal(compareSemver('1.0.0-rc-2', '1.0.0-rc-1'), 1);

    const html = renderPatchNotesHtml('## Notes\n- **Fixed** `a.js` [ok](https://github.com/j2k3k/depart) [bad](javascript:alert(1)) [cred](https://u:p@github.com/a/b) <script>x()</script>');
    assert.match(html, /<h5>Notes<\/h5>.*<strong>Fixed<\/strong>.*<code>a\.js<\/code>.*href="https:\/\/github\.com\/j2k3k\/depart"/);
    assert.equal(html.includes('<script>') || html.includes('javascript:') || html.includes('u:p@'), false);

    // Zero link bleed, literal code spans, and linear-time ReDoS immunity
    const bleed = renderPatchNotesHtml('[click **here](https://github.com/j2k3k/depart) tail**');
    assert.match(bleed, /<a href="https:\/\/github\.com\/j2k3k\/depart"[^>]*>click \*\*here<\/a> tail\*\*/);
    const codeSpan = renderPatchNotesHtml('`**not bold** [not link](https://github.com/j2k3k/depart)`');
    assert.equal(codeSpan, '<p><code>**not bold** [not link](https://github.com/j2k3k/depart)</code></p>');
    const t0 = performance.now();
    renderPatchNotesHtml('['.repeat(5000) + ' ' + '[a]('.repeat(3000));
    assert.ok((performance.now() - t0) < 100, 'linear parser avoids catastrophic backtracking');

    // Tar extraction hardening
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const info = extractTarGzSafe(makeUpdateTar({ commit: sha }), path.join(tmp, 'ok'));
    assert.equal(info.gitCommit, sha);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/../../evil', content: 'x' }]), path.join(tmp, 's1')), /traversal/);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: '/etc/evil', content: 'x' }]), path.join(tmp, 's2')), /absolute/);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'C:\\evil', content: 'x' }]), path.join(tmp, 's3')), /absolute/);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/sym', typeflag: '2', linkname: '/etc/passwd' }]), path.join(tmp, 's4')), /disallowed/);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/h', typeflag: '1', linkname: 'a/x' }]), path.join(tmp, 's5')), /disallowed/);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/1', content: '1' }, { name: 'a/2', content: '2' }]), path.join(tmp, 's6'), { maxFiles: 1 }), /file count/);
    assert.throws(() => extractTarGzSafe(Buffer.from('not-gzip-at-all-12345'), path.join(tmp, 's7')), /valid gzip/);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/Server/x.js', content: '1' }, { name: 'a/server/x.js', content: '2' }]), path.join(tmp, 's8')), /duplicate|case-colliding/i);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/cafe\u0301.txt', content: '1' }, { name: 'a/caf\u00e9.txt', content: '2' }]), path.join(tmp, 's9')), /duplicate|case-colliding/i);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/CON.txt', content: '1' }]), path.join(tmp, 's10')), /reserved|unsafe/i);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/x:ads', content: '1' }]), path.join(tmp, 's11')), /reserved|unsafe/i);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'a/trail.', content: '1' }]), path.join(tmp, 's12')), /reserved|unsafe/i);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'd1/', dir: true }, { name: 'd2/', dir: true }, { name: 'd3/', dir: true }], ''), path.join(tmp, 's13'), { maxEntries: 2 }), /entry count/i);
    assert.throws(() => extractTarGzSafe(buildTarGz([{ name: 'pax', typeflag: 'x', content: '99 bad\n' }, { name: 'a/f', content: '1' }]), path.join(tmp, 's14')), /PAX/i);

    // Post-EOF smuggling stops at double zero block
    const eofDir = path.join(tmp, 'eof');
    extractTarGzSafe(buildTarGz([{ name: 'a/legit.txt', content: 'ok' }], '', { rawTrailerEntries: [{ name: 'a/smuggled.txt', content: 'bad' }] }), eofDir);
    assert.equal(fs.existsSync(path.join(eofDir, 'a/legit.txt')), true);
    assert.equal(fs.existsSync(path.join(eofDir, 'a/smuggled.txt')), false);
});

test('boundary fetchTrustedHttps: cross-origin header strip and streaming body past timeoutMs', async () => {
    const policy = { hosts: new Set(['github.com', 'objects.githubusercontent.com']), label: 'test' };
    const seenHeaders = [];
    const { response } = await fetchTrustedHttps('https://github.com/j2k3k/depart/archive/main.tar.gz', {
        policy,
        headers: { Authorization: 'Bearer secret', Cookie: 'a=b', 'X-GitHub-Api-Version': '2022-11-28', Accept: '*/*' },
        fetchImpl: async (u, init) => {
            seenHeaders.push({ u, headers: { ...init.headers } });
            if (u.startsWith('https://github.com/')) {
                return new Response('', { status: 302, headers: { location: 'https://objects.githubusercontent.com/file.tgz' } });
            }
            return new Response('ok', { status: 200 });
        },
    });
    assert.equal(response.status, 200);
    assert.equal(seenHeaders.length, 2);
    assert.equal(seenHeaders[1].headers.Authorization, undefined);
    assert.equal(seenHeaders[1].headers.Cookie, undefined);
    assert.equal(seenHeaders[1].headers['X-GitHub-Api-Version'], undefined);
    assert.equal(seenHeaders[1].headers.Accept, '*/*');

    // streaming: true clears per-hop header timeout once headers resolve so slow multi-GB transfers do not abort
    const { response: streamRes } = await fetchTrustedHttps('https://objects.githubusercontent.com/model.gguf', {
        policy,
        timeoutMs: 60,
        streaming: true,
        fetchImpl: async (_u, init) => {
            const body = new ReadableStream({
                async start(controller) {
                    controller.enqueue(Buffer.from('chunk1-'));
                    await new Promise(r => setTimeout(r, 110));
                    if (init.signal?.aborted) {
                        controller.error(new Error('aborted'));
                        return;
                    }
                    controller.enqueue(Buffer.from('chunk2'));
                    controller.close();
                },
            });
            return new Response(body, { status: 200 });
        },
    });
    assert.equal(await streamRes.text(), 'chunk1-chunk2');
});

test('updater core: release/commit checks, repo-scoping, SHA-256 matching, staged npm ci, symlink/downgrade guards', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-upd-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const oldSha = '1111111111111111111111111111111111111111', newSha = '2222222222222222222222222222222222222222';
    const dir = path.join(tmp, 'app');
    makeFakeInstall(dir, { version: '0.1.0', commit: oldSha });
    const arc = makeUpdateTar({ version: '0.2.0', commit: newSha });
    const shaHex = crypto.createHash('sha256').update(arc).digest('hex');

    // Reject cross-repo release assets & path-traversal head.sha
    await assert.rejects(() => checkForUpdates({
        projectRoot: dir,
        fetchImpl: async () => new Response(JSON.stringify({
            tag_name: 'v0.9.0',
            assets: [{ name: 'depart-0.9.0.tgz', browser_download_url: 'https://github.com/attacker/evil/releases/download/v0.9.0/depart-0.9.0.tgz' }],
        }), { status: 200 }),
    }), /outside configured GitHub repository/i);

    await assert.rejects(() => checkForUpdates({
        projectRoot: dir,
        fetchImpl: async (u) => u.endsWith('/commits/main')
            ? new Response(JSON.stringify({ sha: '../../../attacker/evil/archive/main' }), { status: 200 })
            : new Response('', { status: 404 }),
    }), /Invalid commit SHA/i);

    const rel = await checkForUpdates({
        projectRoot: dir,
        fetchImpl: async (u) => u.endsWith('/releases/latest')
            ? new Response(JSON.stringify({
                tag_name: 'v0.2.0', body: '- Added updater',
                assets: [
                    { name: 'depart-0.2.0.tgz', browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.2.0/depart-0.2.0.tgz' },
                    { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.2.0/SHA256SUMS.txt' },
                ],
            }), { status: 200 })
            : new Response('', { status: 404 }),
    });
    assert.equal(rel.updateAvailable, true);
    assert.equal(rel.kind, 'release');
    assert.equal(rel.archiveName, 'depart-0.2.0.tgz');

    // SHA-256 mismatch & wrong filename rejected
    await assert.rejects(() => applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl, sha256Url: rel.sha256Url, archiveName: rel.archiveName,
        fetchImpl: async (u) => new Response(u.endsWith('SHA256SUMS.txt') ? `${shaHex} wrong-file.tgz\n` : arc, { status: 200 }),
    }), /SHA-256/);

    // Archive missing package-lock.json rejected
    await assert.rejects(() => applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl,
        fetchImpl: async () => new Response(makeUpdateTar({ version: '0.2.0', commit: newSha, omitLock: true }), { status: 200 }),
    }), /complete Depart project/i);

    // Staged npm ci failure leaves live node_modules and package.json untouched
    await assert.rejects(() => applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl,
        fetchImpl: async () => new Response(makeUpdateTar({ version: '0.2.0', commit: newSha, lockExtra: 'x' }), { status: 200 }),
        runNpmCi: () => { throw new Error('offline boom'); },
    }), /offline boom/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '0.1.0');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules/keep-dep/index.js')), true);

    // Pre-swap TOCTOU rejection leaves disk untouched
    await assert.rejects(() => applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl,
        beforeSwap: () => { throw new PublicUpdateError('Relay became busy', 409); },
        fetchImpl: async () => new Response(arc, { status: 200 }),
    }), /Relay became busy/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '0.1.0');

    // Commit mismatch & version downgrade rejected
    await assert.rejects(() => applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl, targetCommit: '9'.repeat(40),
        fetchImpl: async () => new Response(arc, { status: 200 }),
    }), /commit SHA/i);
    await assert.rejects(() => applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl,
        fetchImpl: async () => new Response(makeUpdateTar({ version: '0.0.9', commit: newSha }), { status: 200 }),
    }), /downgrade/i);

    // Symlinked destination refused
    const symDir = path.join(tmp, 'sym-app');
    makeFakeInstall(symDir, { version: '0.1.0', commit: oldSha });
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.rmSync(path.join(symDir, 'web'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(symDir, 'web'));
    await assert.rejects(() => applyUpdate({
        projectRoot: symDir, downloadUrl: rel.downloadUrl,
        fetchImpl: async () => new Response(arc, { status: 200 }),
    }), /symlinked/i);

    // Git checkout guard: applyUpdate refuses & checkForUpdates without saved build ID never nags with kind: 'sync'
    const gitDir = path.join(tmp, 'git');
    makeFakeInstall(gitDir, { withGit: true });
    const gitCheck = await checkForUpdates({
        projectRoot: gitDir,
        fetchImpl: async (u) => u.endsWith('/commits/main')
            ? new Response(JSON.stringify({ sha: newSha }), { status: 200 })
            : new Response('', { status: 404 }),
    });
    assert.equal(gitCheck.updateAvailable, false);
    assert.match(gitCheck.notes, /git pull/);
    await assert.rejects(() => applyUpdate({ projectRoot: gitDir, downloadUrl: rel.downloadUrl, fetchImpl: async () => new Response(arc, { status: 200 }) }), /Git checkout/i);

    // Multi-line SHA256SUMS matches exact archive entry and applies cleanly
    const multiSums = `${'0'.repeat(64)}  other.tgz\n${shaHex}  depart-0.2.0.tgz\n`;
    const applied = await applyUpdate({
        projectRoot: dir, downloadUrl: rel.downloadUrl, sha256Url: rel.sha256Url, archiveName: rel.archiveName,
        targetVersion: '0.2.0', targetCommit: newSha, targetRef: 'v0.2.0',
        fetchImpl: async (u) => new Response(u.endsWith('SHA256SUMS.txt') ? multiSums : arc, { status: 200 }),
    });
    assert.equal(applied.ok, true);
    assert.equal(readInstalledState(dir).version, '0.2.0');
    assert.equal(fs.readFileSync(path.join(dir, 'data/story.jsonl'), 'utf8'), '{"mes":"keep me"}\n');
    assert.equal(fs.readFileSync(path.join(dir, 'models/test.gguf'), 'utf8'), 'GGUF');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.local.json'), 'utf8')).defaults.playerName, 'Aria');
});

test('HTTP update API: Gate fresh-auth, config fail-closed, coalescing, body limits & AI tab', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-upd-api-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const installDir = path.join(tmp, 'app'), cfgPath = path.join(installDir, 'config.local.json');
    makeFakeInstall(installDir, { version: '0.1.0', commit: '1111111111111111111111111111111111111111' });
    const arc = makeUpdateTar({ version: '0.2.0', commit: '3333333333333333333333333333333333333333' });

    // isRelayBusy catches door.holding / cleanup recovery / PURGING / engine.busy (while allowing offline backend recovery)
    assert.equal(isRelayBusy({ engine: { door: { holding: true } } }), true);
    assert.equal(isRelayBusy({ engine: { door: { recovery: { reason: 'cleanup' } } } }), true);
    assert.equal(isRelayBusy({ engine: { door: { recovery: { reason: 'backend' } } } }), false);
    assert.equal(isRelayBusy({ engine: { door: { lane: 'PURGING' } } }), true);
    assert.equal(isRelayBusy({ engine: { busy: true } }), true);
    assert.equal(isRelayBusy({ engine: { door: { holding: false, active: 0, waiting: 0, lane: 'IDLE' }, busy: false } }), false);
    // Trailing slash on long stream path
    assert.equal(isLongStreamPath('/api/relay/start/'), true);

    const calls = [];
    let restarts = 0;
    const srv = await createDepartServer({
        port: 0, dataRoot: path.join(tmp, 'data'), configPath: cfgPath,
        updateProjectRoot: installDir, updateAutoCheckDelayMs: 20, updateAutoCheckCadenceMs: 24 * 60 * 60 * 1000,
        onRestart: () => { restarts++; },
        gate: { hosts: ['depart.example.ts.net'] }, log: () => {}, relayLog: () => {},
        updateFetch: async (u) => {
            calls.push(u);
            await new Promise(r => setTimeout(r, 15));
            if (u.endsWith('/releases/latest')) {
                return new Response(JSON.stringify({
                    tag_name: 'v0.2.0', body: '- Daily opt-in check',
                    assets: [{ name: 'depart-0.2.0.tgz', browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.2.0/depart-0.2.0.tgz' }],
                }), { status: 200 });
            }
            return u.endsWith('.tgz') ? new Response(arc, { status: 200 }) : new Response('', { status: 404 });
        },
    });
    const base = `http://127.0.0.1:${await srv.listen()}`;
    t.after(() => srv.close());

    // 1. Offline by default -> ZERO outbound calls + bootId present
    const ping0 = await fetch(`${base}/api/ping`).then(r => r.json());
    assert.equal(ping0.update.autoCheck, false);
    assert.match(String(ping0.bootId || ''), /^[0-9a-f]{16}$/);
    assert.equal((await fetch(`${base}/api/update/status`).then(r => r.json())).autoCheck, false);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(calls.length, 0);

    // Trailing-slash body-limit bypass closed (1 MiB limit enforced on /api/settings/save/, 64 KiB on /api/update/preferences/)
    const bigRes = await fetch(`${base}/api/settings/save/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(1200 * 1024) }),
    });
    assert.equal(bigRes.status, 413);
    const bigUpdRes = await fetch(`${base}/api/update/preferences/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoCheck: false, pad: 'x'.repeat(80 * 1024) }),
    });
    assert.equal(bigUpdRes.status, 413);

    // 2. Non-admin member blocked (403)
    for (const [m, p] of [['GET', '/api/update/status'], ['POST', '/api/update/preferences'], ['POST', '/api/update/check'], ['POST', '/api/update/apply']]) {
        const res = await gateReq(srv.port, m, p, {
            Host: 'depart.example.ts.net', Origin: 'https://depart.example.ts.net', 'Content-Type': 'application/json', 'X-Depart-Account': 'u-bob',
            ...srv.signGateHeaders({ method: m, originalUrl: p, account: { id: 'a2', handle: 'u-bob', role: 'member', username: 'bob' } }),
        }, m === 'POST' ? '{"autoCheck":true,"planId":"x"}' : null);
        assert.equal(res.status, 403);
        assert.match(String(res.json?.error || ''), /Admin permission/i);
    }
    assert.equal(calls.length, 0);

    // 3. Opt-in daily toggle ON -> persists, runs 1 quiet check, never auto-installs
    assert.equal((await fetch(`${base}/api/update/preferences`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"autoCheck":true}' })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).update.autoCheck, true);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(calls.length, 1);
    assert.equal(readInstalledState(installDir).version, '0.1.0');
    assert.equal((await fetch(`${base}/api/ping`).then(r => r.json())).update.available.latestVersion, '0.2.0');
    assert.equal((await fetch(`${base}/api/update/preferences`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"autoCheck":false}' })).status, 200);

    // Corrupt config.local.json fails closed (500) without wiping file
    const savedCfg = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(cfgPath, '{corrupt json');
    const corruptRes = await fetch(`${base}/api/update/preferences`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"autoCheck":true}' });
    assert.equal(corruptRes.status, 500);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{corrupt json');
    fs.writeFileSync(cfgPath, savedCfg);

    // /api/setup/apply preserves update.autoCheck: false
    const setupRes = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: 11434, model: 'test-m' }),
    });
    assert.equal(setupRes.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).update.autoCheck, false);
    assert.equal((await fetch(`${base}/api/ping`).then(r => r.json())).update.autoCheck, false);

    // Try header rejected on /api/update/check, and concurrent checks coalesce into 1 outbound call
    assert.equal((await fetch(`${base}/api/update/check`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' }, body: '{}' })).status, 409);
    const beforeCoalesce = calls.length;
    const [chk1, chk2] = await Promise.all([
        fetch(`${base}/api/update/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()),
        fetch(`${base}/api/update/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()),
    ]);
    assert.equal(calls.length - beforeCoalesce, 1, 'concurrent checks coalesce into one GitHub call');
    assert.equal(chk1.planId, chk2.planId);

    // 4. Try/busy/bad-plan guards
    assert.equal((await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' }, body: JSON.stringify({ planId: chk1.planId }) })).status, 409);
    assert.equal((await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"planId":"bad"}' })).status, 400);

    const tr = await fetch(`${base}/api/relay/memory/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"isolated":true,"protocol":5,"avatar":"Depart Narrator.png","file":"UpdTry"}' }).then(r => r.json());
    assert.equal((await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planId: chk1.planId }) })).status, 409);
    await fetch(`${base}/api/relay/delete-fork`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ avatar: 'Depart Narrator.png', file: 'UpdTry', tryId: tr.id, temporary: true }) });

    // Remote Gate admin WITHOUT fresh re-auth gets 403 reauth-required (planId NOT consumed!)
    const staleGateRes = await gateReq(srv.port, 'POST', '/api/update/apply', {
        Host: 'depart.example.ts.net', Origin: 'https://depart.example.ts.net', 'Content-Type': 'application/json', 'X-Depart-Account': 'default-user',
        ...srv.signGateHeaders({ method: 'POST', originalUrl: '/api/update/apply', account: { id: 'a1', handle: 'default-user', role: 'admin', username: 'admin' }, fresh: false }),
    }, JSON.stringify({ planId: chk1.planId }));
    assert.equal(staleGateRes.status, 403);
    assert.equal(staleGateRes.json?.code, 'reauth-required');

    // Remote Gate admin WITH fresh re-auth succeeds using the unconsumed planId and returns previousBootId
    const freshGateRes = await gateReq(srv.port, 'POST', '/api/update/apply', {
        Host: 'depart.example.ts.net', Origin: 'https://depart.example.ts.net', 'Content-Type': 'application/json', 'X-Depart-Account': 'default-user',
        ...srv.signGateHeaders({ method: 'POST', originalUrl: '/api/update/apply', account: { id: 'a1', handle: 'default-user', role: 'admin', username: 'admin' }, fresh: true }),
    }, JSON.stringify({ planId: chk1.planId }));
    const ok = freshGateRes.json;
    assert.equal(freshGateRes.status, 200);
    assert.equal(ok.ok, true);
    assert.equal(ok.version, '0.2.0');
    assert.equal(ok.previousBootId, ping0.bootId);
    assert.equal(readInstalledState(installDir).version, '0.2.0');
    await new Promise(r => setTimeout(r, 420));
    assert.equal(restarts, 1);

    // 5. Story Tools AI card: shown (unchecked by default) for admins, hidden for members
    const renderRole = (isAdmin) => {
        const store = createStore({ storage: null });
        store.state.account = { handle: isAdmin ? 'default-user' : 'u-bob', username: isAdmin ? 'admin' : 'bob', role: isAdmin ? 'admin' : 'member', isAdmin };
        store.state.update = { version: '0.1.0', shortCommit: 'bcd8a17', autoCheck: false, available: null };
        let htmlOut = '';
        const noop = () => ({ addEventListener: () => {}, querySelector: () => noop(), querySelectorAll: () => [], innerHTML: '' });
        renderAiTab({
            bodyEl: { addEventListener: () => {}, querySelector: () => noop(), querySelectorAll: () => [], get innerHTML() { return htmlOut; }, set innerHTML(v) { htmlOut = String(v); } },
            store, api: { setUpdatePreferences: async () => ({ ok: true }) }, toast: () => {}, voices: null, painter: { imageModels: { standard: [], nsfw: [] } },
            onSaveSettings: async () => {}, onRefreshModels: () => {}, onSwitchModel: () => {}, onOpenSetup: () => {}, onOpenUpdate: () => {}, state: { aiRulesDraft: null },
        });
        return htmlOut;
    };
    assert.match(renderRole(true), /id="btnOpenUpdate"[\s\S]*id="aiAutoCheckUpdates" type="checkbox"\s*\/>/);
    assert.equal(renderRole(false).includes('btnOpenUpdate'), false);
});

test('E1 bounded body readers: fetchJsonQuiet and updater fetchTrusted pre-reject Content-Length, cancel overflowing streams, and handle mid-stream errors', async () => {
    // --- Part 1: server/util.mjs fetchJsonQuiet ---
    // (a) Content-Length pre-reject above maxBytes cancels body before reading
    {
        let cancelled = false;
        let pulled = false;
        let readerAcquired = false;
        const stream = new ReadableStream({
            pull(controller) {
                pulled = true;
                controller.enqueue(Buffer.from('{"ok":true}'));
                controller.close();
            },
            cancel() {
                cancelled = true;
            },
        }, { highWaterMark: 0 });
        const origGetReader = stream.getReader.bind(stream);
        stream.getReader = (...args) => {
            readerAcquired = true;
            return origGetReader(...args);
        };
        const res = await fetchJsonQuiet('http://127.0.0.1:1/test', {
            maxBytes: 64,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': '200' }),
                body: stream,
            }),
        });
        assert.deepEqual(res, { ok: false, status: 200, json: null });
        assert.equal(cancelled, true, 'oversized Content-Length must cancel response body');
        assert.equal(readerAcquired, false, 'oversized Content-Length must not acquire reader');
        assert.equal(pulled, false, 'oversized Content-Length must not read body stream');
    }

    // (b) Chunked stream exceeding maxBytes cancels reader and rejects cleanly
    {
        let cancelled = false;
        let pulls = 0;
        const stream = new ReadableStream({
            pull(controller) {
                pulls++;
                if (pulls > 5) {
                    controller.close();
                    return;
                }
                controller.enqueue(Buffer.alloc(30, 0x61));
            },
            cancel() {
                cancelled = true;
            },
        });
        const res = await fetchJsonQuiet('http://127.0.0.1:1/test', {
            maxBytes: 64,
            fetchImpl: async () => new Response(stream, { status: 200 }),
        });
        assert.deepEqual(res, { ok: false, status: 200, json: null });
        assert.equal(cancelled, true, 'overflowing chunked stream must cancel reader');
        assert.ok(pulls <= 4, 'stream reader stopped promptly after exceeding maxBytes');

        // Exact maxBytes boundary succeeds
        const exactJson = '{"ok":true}';
        const okRes = await fetchJsonQuiet('http://127.0.0.1:1/test', {
            maxBytes: Buffer.byteLength(exactJson, 'utf8'),
            fetchImpl: async () => new Response(exactJson, { status: 200 }),
        });
        assert.deepEqual(okRes, { ok: true, status: 200, json: { ok: true } });
    }

    // (c) Mid-stream read error rejects cleanly without throwing
    {
        let step = 0;
        const stream = new ReadableStream({
            pull(controller) {
                step++;
                if (step === 1) {
                    controller.enqueue(Buffer.from('{"partial":'));
                } else {
                    controller.error(new Error('ECONNRESET mid-stream'));
                }
            },
        });
        const res = await fetchJsonQuiet('http://127.0.0.1:1/test', {
            maxBytes: 1024,
            fetchImpl: async () => new Response(stream, { status: 200 }),
        });
        assert.deepEqual(res, { ok: false, status: 0, json: null });
    }

    // (d) Fallback res.text() path when res.body has no getReader
    {
        const overText = await fetchJsonQuiet('http://127.0.0.1:1/test', {
            maxBytes: 32,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: new Headers(),
                body: null,
                async text() { return JSON.stringify({ pad: 'x'.repeat(64) }); },
            }),
        });
        assert.deepEqual(overText, { ok: false, status: 200, json: null });

        const okText = await fetchJsonQuiet('http://127.0.0.1:1/test', {
            maxBytes: 64,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: new Headers(),
                body: null,
                async text() { return '{"fallback":true}'; },
            }),
        });
        assert.deepEqual(okText, { ok: true, status: 200, json: { fallback: true } });
    }

    // --- Part 2: server/updater.mjs fetchTrusted / readBodyCapped ---
    const trustedUrl = 'https://codeload.github.com/j2k3k/depart/tar.gz/main';

    // (a) Content-Length pre-reject above maxBytes AND malformed non-numeric Content-Length
    for (const badCl of ['200', 'not-a-number']) {
        let cancelled = false;
        let pulled = false;
        let readerAcquired = false;
        const stream = new ReadableStream({
            pull(controller) {
                pulled = true;
                controller.enqueue(Buffer.from('data'));
                controller.close();
            },
            cancel() {
                cancelled = true;
            },
        }, { highWaterMark: 0 });
        const origGetReader = stream.getReader.bind(stream);
        stream.getReader = (...args) => {
            readerAcquired = true;
            return origGetReader(...args);
        };
        await assert.rejects(
            () => fetchTrusted(trustedUrl, {
                maxBytes: 64,
                fetchImpl: async () => ({
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'content-length': badCl }),
                    body: stream,
                }),
            }),
            (err) => err instanceof PublicUpdateError
                && err.isPublic === true
                && err.statusCode === 502
                && err.message === 'Download exceeds size limit.',
        );
        assert.equal(cancelled, true, `Content-Length "${badCl}" must cancel body`);
        assert.equal(readerAcquired, false, `Content-Length "${badCl}" must not acquire reader`);
        assert.equal(pulled, false, `Content-Length "${badCl}" must pre-reject before reading`);
    }

    // (b) Chunked stream exceeding maxBytes cancels reader and throws PublicUpdateError(502)
    {
        let cancelled = false;
        let pulls = 0;
        const stream = new ReadableStream({
            pull(controller) {
                pulls++;
                if (pulls > 5) {
                    controller.close();
                    return;
                }
                controller.enqueue(Buffer.alloc(30, 0x42));
            },
            cancel() {
                cancelled = true;
            },
        });
        await assert.rejects(
            () => fetchTrusted(trustedUrl, {
                maxBytes: 64,
                fetchImpl: async () => new Response(stream, { status: 200 }),
            }),
            (err) => err instanceof PublicUpdateError
                && err.isPublic === true
                && err.statusCode === 502
                && err.message === 'Download exceeds size limit.',
        );
        assert.equal(cancelled, true, 'overflowing updater stream must cancel reader');
        assert.ok(pulls <= 4);

        // Exact maxBytes chunked stream succeeds
        let sent = 0;
        const exactStream = new ReadableStream({
            pull(controller) {
                if (sent >= 2) {
                    controller.close();
                    return;
                }
                sent++;
                controller.enqueue(Buffer.alloc(32, 0x43));
            },
        });
        const exactRes = await fetchTrusted(trustedUrl, {
            maxBytes: 64,
            fetchImpl: async () => new Response(exactStream, { status: 200 }),
        });
        assert.equal(exactRes.ok, true);
        assert.equal(exactRes.status, 200);
        assert.equal(exactRes.buffer.length, 64);
    }

    // (c) Mid-stream read errors map cleanly to PublicUpdateError(502)
    {
        let step = 0;
        const errStream = new ReadableStream({
            pull(controller) {
                step++;
                if (step === 1) controller.enqueue(Buffer.from('part-1'));
                else controller.error(new Error('socket hang up'));
            },
        });
        await assert.rejects(
            () => fetchTrusted(trustedUrl, {
                maxBytes: 1024,
                fetchImpl: async () => new Response(errStream, { status: 200 }),
            }),
            (err) => err instanceof PublicUpdateError
                && err.isPublic === true
                && err.statusCode === 502
                && err.message === 'Interrupted while downloading from GitHub.',
        );

        let stepTimeout = 0;
        const timeoutStream = new ReadableStream({
            pull(controller) {
                stepTimeout++;
                if (stepTimeout === 1) controller.enqueue(Buffer.from('part-1'));
                else controller.error(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
            },
        });
        await assert.rejects(
            () => fetchTrusted(trustedUrl, {
                maxBytes: 1024,
                fetchImpl: async () => new Response(timeoutStream, { status: 200 }),
            }),
            (err) => err instanceof PublicUpdateError
                && err.isPublic === true
                && err.statusCode === 502
                && err.message === 'Timed out while downloading from GitHub.',
        );
    }

    // (d) Fallback res.arrayBuffer() path when res.body has no getReader
    {
        await assert.rejects(
            () => fetchTrusted(trustedUrl, {
                maxBytes: 32,
                fetchImpl: async () => ({
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    body: null,
                    async arrayBuffer() { return Buffer.alloc(64); },
                }),
            }),
            (err) => err instanceof PublicUpdateError
                && err.statusCode === 502
                && err.message === 'Download exceeds size limit.',
        );

        const okBufRes = await fetchTrusted(trustedUrl, {
            maxBytes: 64,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: new Headers(),
                body: null,
                async arrayBuffer() { return Buffer.from('ok-buf'); },
            }),
        });
        assert.equal(okBufRes.ok, true);
        assert.equal(okBufRes.buffer.toString('utf8'), 'ok-buf');
    }

    // (e) Connection / timeout / caller-abort errors in fetchTrusted
    await assert.rejects(
        () => fetchTrusted(trustedUrl, {
            fetchImpl: async () => { throw new Error('ENETUNREACH'); },
        }),
        (err) => err instanceof PublicUpdateError && err.statusCode === 502 && /Could not connect to GitHub/i.test(err.message),
    );
    await assert.rejects(
        () => fetchTrusted(trustedUrl, {
            fetchImpl: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
        }),
        (err) => err instanceof PublicUpdateError && err.statusCode === 502 && /Timed out connecting to GitHub/i.test(err.message),
    );
    const abortCtl = new AbortController();
    abortCtl.abort();
    await assert.rejects(
        () => fetchTrusted(trustedUrl, {
            signal: abortCtl.signal,
            fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
        }),
        (err) => err?.name === 'AbortError' && !(err instanceof PublicUpdateError),
    );
});

test('B-SETUP-3: POST /api/update/preferences rejects symlinked and non-regular configPath without overwriting', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-upd-symcfg-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const installDir = path.join(tmp, 'app');
    const cfgPath = path.join(installDir, 'config.local.json');
    makeFakeInstall(installDir, { version: '0.1.0', commit: '1111111111111111111111111111111111111111' });

    const srv = await createDepartServer({
        port: 0,
        dataRoot: path.join(tmp, 'data'),
        configPath: cfgPath,
        updateProjectRoot: installDir,
        disableRelay: true,
        log: () => {},
    });
    const base = `http://127.0.0.1:${await srv.listen()}`;
    t.after(() => srv.close());

    // 1. Symlink pointing to an existing real config file must fail closed and NEVER wipe/replace symlink or target
    const targetCfg = path.join(tmp, 'real-config.json');
    const originalBody = `${JSON.stringify({ port: 8000, defaults: { playerName: 'Aria' }, update: { autoCheck: false } }, null, 2)}\n`;
    fs.writeFileSync(targetCfg, originalBody);
    fs.unlinkSync(cfgPath);
    fs.symlinkSync(targetCfg, cfgPath);

    const symRes = await fetch(`${base}/api/update/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoCheck: true }),
    });
    assert.ok(symRes.status === 400 || symRes.status === 500, `Expected 400/500 for symlinked configPath, got ${symRes.status}`);
    assert.equal(fs.lstatSync(cfgPath).isSymbolicLink(), true, 'configPath must remain a symlink (never overwritten)');
    assert.equal(fs.readFileSync(targetCfg, 'utf8'), originalBody, 'symlink target config must remain untouched');
    const statusAfterSym = await fetch(`${base}/api/update/status`).then(r => r.json());
    assert.equal(statusAfterSym.autoCheck, false, 'failed preference update must not mutate in-memory autoCheck');

    // 2. Dangling symlink at configPath must also fail closed without replacing the symlink
    fs.unlinkSync(cfgPath);
    fs.symlinkSync(path.join(tmp, 'does-not-exist.json'), cfgPath);
    const danglingRes = await fetch(`${base}/api/update/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoCheck: true }),
    });
    assert.ok(danglingRes.status === 400 || danglingRes.status === 500, `Expected 400/500 for dangling symlink configPath, got ${danglingRes.status}`);
    assert.equal(fs.lstatSync(cfgPath).isSymbolicLink(), true, 'dangling symlink must not be overwritten');

    // 3. Non-regular file (directory) at configPath must fail closed without modifying it
    fs.unlinkSync(cfgPath);
    fs.mkdirSync(cfgPath);
    const dirRes = await fetch(`${base}/api/update/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoCheck: true }),
    });
    assert.ok(dirRes.status === 400 || dirRes.status === 500, `Expected 400/500 for directory configPath, got ${dirRes.status}`);
    assert.equal(fs.lstatSync(cfgPath).isDirectory(), true, 'directory at configPath must remain intact');
});

test('B-CORE-1: install-manifest generatedDirPrefixes, exported parseExpectedSha256, and stale addon/update tmp sweeping', async (t) => {
    const manifestPath = new URL('../scripts/install-manifest.json', import.meta.url);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(Array.isArray(manifest.generatedDirPrefixes), 'install-manifest.json must declare generatedDirPrefixes');
    assert.ok(manifest.generatedDirPrefixes.includes('.depart-update-tmp-'), 'generatedDirPrefixes must include .depart-update-tmp-');
    assert.ok(manifest.generatedDirPrefixes.includes('.depart-addon-tmp-'), 'generatedDirPrefixes must include .depart-addon-tmp-');

    const updaterMod = await import('../server/updater.mjs');
    assert.equal(typeof updaterMod.parseExpectedSha256, 'function', 'server/updater.mjs must export parseExpectedSha256');
    const hUnnamed = 'a'.repeat(64);
    const hNamed = 'b'.repeat(64);
    assert.equal(
        updaterMod.parseExpectedSha256(`${hUnnamed}\n${hNamed}  depart-importers-0.1.9.tgz\n`, 'depart-importers-0.1.9.tgz'),
        hNamed,
        'named asset digest must not be shadowed by an earlier unnamed hash line',
    );
    assert.equal(
        updaterMod.parseExpectedSha256(`${hNamed}\n`, 'depart-importers-0.1.9.tgz'),
        hNamed,
        'single unnamed hash line remains accepted',
    );
    assert.equal(
        updaterMod.parseExpectedSha256(`${hUnnamed}\n${hNamed}  other-file.tgz\n`, 'depart-importers-0.1.9.tgz'),
        '',
        'ambiguous unnamed + non-matching named line must fail closed',
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-sweep-tmp-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const oldSha = '1111111111111111111111111111111111111111';
    const newSha = '4444444444444444444444444444444444444444';
    const appDir = path.join(tmp, 'app');
    makeFakeInstall(appDir, { version: '0.1.0', commit: oldSha });

    const staleUpdateDir = path.join(appDir, '.depart-update-tmp-stale1');
    const staleAddonDir = path.join(appDir, '.depart-addon-tmp-stale1');
    const freshAddonDir = path.join(appDir, '.depart-addon-tmp-fresh1');
    const outsideTarget = path.join(tmp, 'outside-keep');
    const symAddonDir = path.join(appDir, '.depart-addon-tmp-sym1');
    for (const d of [staleUpdateDir, staleAddonDir, freshAddonDir, outsideTarget]) {
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'marker.txt'), 'keep-check');
    }
    fs.symlinkSync(outsideTarget, symAddonDir);
    const oldTime = new Date(Date.now() - (2 * 60 * 60 * 1000));
    fs.utimesSync(staleUpdateDir, oldTime, oldTime);
    fs.utimesSync(staleAddonDir, oldTime, oldTime);

    const arc = makeUpdateTar({ version: '0.2.0', commit: newSha });
    const applied = await applyUpdate({
        projectRoot: appDir,
        downloadUrl: 'https://github.com/j2k3k/depart/releases/download/v0.2.0/depart-0.2.0.tgz',
        targetVersion: '0.2.0',
        targetCommit: newSha,
        targetRef: 'v0.2.0',
        fetchImpl: async () => new Response(arc, { status: 200 }),
    });
    assert.equal(applied.ok, true);
    assert.equal(fs.existsSync(staleUpdateDir), false, 'stale .depart-update-tmp-* dir must be swept');
    assert.equal(fs.existsSync(staleAddonDir), false, 'stale .depart-addon-tmp-* dir must be swept alongside update temp dirs');
    assert.equal(fs.existsSync(freshAddonDir), true, 'fresh .depart-addon-tmp-* dir must not be swept');
    assert.equal(fs.existsSync(path.join(outsideTarget, 'marker.txt')), true, 'symlinked .depart-addon-tmp-* target must never be deleted');
});

test('Release asset selection skips add-on tarballs even when listed before core depart-<ver>.tgz', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-asset-sel-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const appDir = path.join(tmp, 'app');
    makeFakeInstall(appDir, { version: '0.1.10', commit: '' });

    // 1. Add-on tarball appears FIRST in GitHub assets list -> must still pick depart-0.1.18.tgz
    const withBoth = await checkForUpdates({
        projectRoot: appDir,
        fetchImpl: async () => new Response(JSON.stringify({
            tag_name: 'v0.1.18',
            name: 'Depart v0.1.18',
            body: 'Release notes',
            assets: [
                {
                    name: 'depart-importers-0.1.18.tgz',
                    browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-importers-0.1.18.tgz',
                },
                {
                    name: 'depart-importers-0.1.18.tgz.sha256',
                    browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-importers-0.1.18.tgz.sha256',
                },
                {
                    name: 'depart-0.1.18.tgz',
                    browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-0.1.18.tgz',
                },
                {
                    name: 'depart-0.1.18.tgz.sha256',
                    browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-0.1.18.tgz.sha256',
                },
            ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(withBoth.updateAvailable, true);
    assert.equal(withBoth.archiveName, 'depart-0.1.18.tgz');
    assert.equal(withBoth.downloadUrl, 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-0.1.18.tgz');
    assert.equal(withBoth.sha256Url, 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-0.1.18.tgz.sha256');

    // 2. If only an add-on tarball exists, fall back to tag source tarball rather than downloading the add-on
    const addonOnly = await checkForUpdates({
        projectRoot: appDir,
        fetchImpl: async () => new Response(JSON.stringify({
            tag_name: 'v0.1.18',
            name: 'Depart v0.1.18',
            body: 'Release notes',
            assets: [
                {
                    name: 'depart-importers-0.1.18.tgz',
                    browser_download_url: 'https://github.com/j2k3k/depart/releases/download/v0.1.18/depart-importers-0.1.18.tgz',
                },
            ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(addonOnly.updateAvailable, true);
    assert.equal(addonOnly.archiveName, '');
    assert.equal(addonOnly.downloadUrl, 'https://github.com/j2k3k/depart/archive/refs/tags/v0.1.18.tar.gz');
    assert.equal(addonOnly.sha256Url, '');
});
