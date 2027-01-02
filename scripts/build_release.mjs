#!/usr/bin/env node
/**
 * Depart (by Cantos AI) — Clean-Clone Release Builder & Playable Build Verifier.
 *
 * Usage:
 *   node scripts/build_release.mjs                # Build dist/depart-<ver>/ + .tgz + full clean-clone playable verification
 *   node scripts/build_release.mjs --verify-only  # Run clean-clone hygiene + test + playable smoke verification in temp dir only
 *   node scripts/build_release.mjs --skip-tests   # Build bundle + hygiene + playable smoke (skip full fast test re-run)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FORBIDDEN_PATH_RES, auditFiles } from './hygiene-rules.mjs';
import { applyUpdate, extractTarGzSafe } from '../server/updater.mjs';
import { RELAY_PREFIX } from '../shared/lib/constants.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FLAGS = new Set(process.argv.slice(2));
const VERIFY_ONLY = FLAGS.has('--verify-only');
const SKIP_TESTS = FLAGS.has('--skip-tests');

const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const RELEASE_NAME = `${PKG.name}-${PKG.version}`;

const MANIFEST = JSON.parse(fs.readFileSync(path.join(HERE, 'install-manifest.json'), 'utf8'));
const RELEASE_DIRS = MANIFEST.appDirs;
const RELEASE_DIR_SET = new Set(MANIFEST.appDirs);
const RELEASE_FILE_SET = new Set(MANIFEST.appFiles);
const RELEASE_ROOTS = [...MANIFEST.appDirs, ...MANIFEST.appFiles];

function isCorePackageFile(rel) {
    const posix = String(rel || '').replace(/\\/g, '/');
    const top = posix.split('/')[0];
    return RELEASE_DIR_SET.has(top) || RELEASE_FILE_SET.has(posix);
}

function walkFiles(baseDir, { roots = [''], skipForbidden = false } = {}) {
    const out = [];
    const visit = (rel) => {
        const full = rel ? path.join(baseDir, rel) : baseDir;
        if (!fs.existsSync(full)) return;
        const st = rel ? fs.lstatSync(full) : fs.statSync(full);
        const posix = rel.replace(/\\/g, '/');
        if (skipForbidden && posix && FORBIDDEN_PATH_RES.some(re => re.test(posix + (st.isDirectory() ? '/' : '')))) return;
        if (st.isDirectory()) {
            for (const ent of fs.readdirSync(full)) visit(rel ? `${posix}/${ent}` : ent);
        } else if (st.isFile()) {
            out.push(posix);
        }
    };
    for (const r of roots) visit(r);
    return out.sort();
}

function collectReleaseFiles() {
    try {
        const tracked = execFileSync('git', ['-C', ROOT, 'ls-files'], { encoding: 'utf8' })
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(Boolean);
        const untracked = execFileSync(
            'git',
            ['-C', ROOT, 'ls-files', '--others', '--exclude-standard', '--', ...RELEASE_DIRS],
            { encoding: 'utf8' },
        )
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(Boolean);
        return [...new Set([...tracked, ...untracked])]
            .filter(rel => fs.existsSync(path.join(ROOT, rel)))
            .filter(rel => !FORBIDDEN_PATH_RES.some(re => re.test(rel)))
            .sort();
    } catch {
        // Fallback when running inside an extracted tarball (no .git directory)
        return walkFiles(ROOT, { roots: RELEASE_ROOTS, skipForbidden: true });
    }
}

function copyTree(files, destDir) {
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    for (const rel of files) {
        const src = path.join(ROOT, rel);
        const dst = path.join(destDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        if (process.platform !== 'win32') {
            const mode = fs.statSync(src).mode & 0o777;
            fs.chmodSync(dst, mode);
        }
    }
}

function auditBundle(bundleDir, files) {
    const violations = auditFiles(bundleDir, files);
    if (violations.length) {
        throw new Error(`Release hygiene audit failed:\n  - ${violations.join('\n  - ')}`);
    }
}

function makeIsolatedEnv(fakeHome, { treeDir = '', extra = {} } = {}) {
    if (treeDir) {
        const rootModules = path.join(ROOT, 'node_modules');
        const dstModules = path.join(treeDir, 'node_modules');
        if (fs.existsSync(rootModules) && !fs.existsSync(dstModules)) {
            fs.symlinkSync(rootModules, dstModules, process.platform === 'win32' ? 'junction' : 'dir');
        }
    }
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, ...extra };
    for (const k of ['DEPART_CONFIG', 'DEPART_DATA_ROOT', 'DEPART_MODELS_DIR', 'DEPART_TTS_ROOT']) {
        if (!(k in extra)) delete env[k];
    }
    return env;
}

async function runPlayableSmoke(cloneDir, fakeHome) {
    const cli = path.join(cloneDir, 'bin', 'depart.mjs');
    const cfgPath = path.join(cloneDir, 'config.local.json');
    const port = 29000 + Math.floor(Math.random() * 9000);
    const base = `http://127.0.0.1:${port}`;
    const env = makeIsolatedEnv(fakeHome, { extra: { DEPART_CONFIG: cfgPath } });

    // Spin up a loopback OpenAI-compatible mock LLM (simulating Ollama / LM Studio / llama-server)
    const mockLlm = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-story-8b', context_length: 16384 }] }));
            return;
        }
        if (req.method === 'POST' && req.url === '/v1/completions') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (payload.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
                res.write(`data: ${JSON.stringify({ choices: [{ text: 'The brass lantern flickers ' }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ text: 'as the harbour gate swings open.' }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
            } else {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ text: 'The harbour gate swings open.' }] }));
            }
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"not found"}');
    });
    await new Promise(r => mockLlm.listen(0, '127.0.0.1', r));
    const llmPort = mockLlm.address().port;

    const runCli = (args, { allowFail = false } = {}) => new Promise((resolve, reject) => {
        execFile(process.execPath, [cli, ...args], { cwd: cloneDir, env, encoding: 'utf8', timeout: 30000 }, (error, stdout, stderr) => {
            const status = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
            if (!allowFail && status !== 0) {
                return reject(new Error(`depart ${args.join(' ')} failed (exit ${status}):\n${stderr || stdout}`));
            }
            resolve({ status, stdout, stderr });
        });
    });

    try {
        // 1. depart init -> point at mock openai-compat LLM
        await runCli(['init', '--config', cfgPath]);
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cfg.port = port;
        cfg.kcpp.backend = 'openai-compat';
        cfg.kcpp.port = llmPort;
        cfg.kcpp.model = 'local-story-8b';
        cfg.gate.enabled = false;
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');

        // 2. depart doctor --json
        const doc = JSON.parse((await runCli(['doctor', '--config', cfgPath, '--json'])).stdout);
        assert.equal(doc.ok, true);
        assert.equal(doc.koboldcpp.backend, 'openai-compat');
        assert.equal(doc.koboldcpp.running, true);

        // 3. depart start --detach
        await runCli(['start', '--detach', '--config', cfgPath]);

        // 4. Core pages & APIs answer 200
        for (const urlPath of ['/', '/about', '/manifest.json', '/api/ping', `${RELAY_PREFIX}/health`, `${RELAY_PREFIX}/models`, '/api/depart/world-rules/sources']) {
            const r = await fetch(`${base}${urlPath}`);
            assert.equal(r.status, 200, `Clean-clone GET ${urlPath} returned ${r.status}`);
        }
        const health = await fetch(`${base}${RELAY_PREFIX}/health`).then(r => r.json());
        assert.equal(health.frontDoor.listening, true);
        assert.equal(health.triesInMemory, 0);

        const models = await fetch(`${base}${RELAY_PREFIX}/models`).then(r => r.json());
        assert.equal(models.current, 'local-story-8b');

        // 5. Real playable story turn: create narrator -> save story -> build prompt -> stream turn!
        const createChar = await fetch(`${base}/api/characters/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Depart Narrator', description: 'Interactive fiction narrator.' }),
        });
        assert.equal(createChar.status, 200);

        const saveStory = await fetch(`${base}/api/chats/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar_url: 'Depart Narrator.png',
                file_name: 'SmokeHarbour',
                chat: [
                    { chat_metadata: { integrity: 'smoke-1', depart: { title: 'Harbour Smoke', playerName: 'Traveler' } } },
                    { name: 'Depart Narrator', is_user: false, mes: 'Mist curls over the harbour stone.' },
                    { name: 'Traveler', is_user: true, mes: '> You lift the brass lantern.' },
                ],
            }),
        });
        assert.equal(saveStory.status, 200);

        const built = await fetch(`${base}/api/depart/build-prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Depart Narrator.png',
                file: 'SmokeHarbour',
                generationType: 'normal',
                modelName: 'local-story-8b',
                usePromptToken: true,
                stream: true,
            }),
        }).then(r => r.json());
        assert.ok(built.promptToken, 'build-prompt returned promptToken');

        const turnRes = await fetch(`${base}${RELAY_PREFIX}/start?id=smoke1&avatar=${encodeURIComponent('Depart Narrator.png')}&chat=SmokeHarbour&type=normal&len=2&device=smoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' },
            body: JSON.stringify(built.params),
        });
        assert.equal(turnRes.status, 200);
        const sse = await turnRes.text();
        assert.ok(sse.includes('harbour gate swings open'), `Streamed turn missing generated text: ${sse}`);

        // 6. Ephemeral Try RAM isolation + fail-closed stop refusal + clean discard
        const tryCreated = await fetch(`${base}${RELAY_PREFIX}/memory/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isolated: true, protocol: 5, avatar: 'Depart Narrator.png', file: 'SmokeTry1' }),
        }).then(r => r.json());
        assert.equal(tryCreated.ok, true);

        const blockedStop = await runCli(['stop', '--config', cfgPath], { allowFail: true });
        assert.notEqual(blockedStop.status, 0, 'depart stop must refuse while a Try is open');

        const tryDiscarded = await fetch(`${base}${RELAY_PREFIX}/delete-fork`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar: 'Depart Narrator.png', file: 'SmokeTry1', tryId: tryCreated.id, temporary: true }),
        }).then(r => r.json());
        assert.equal(tryDiscarded.ok, true);
        const dataDir = path.resolve(cloneDir, cfg.dataRoot);
        const tryDiskPath = path.join(dataDir, 'default-user', 'chats', 'Depart Narrator', 'SmokeTry1.jsonl');
        assert.equal(fs.existsSync(tryDiskPath), false, 'Ephemeral Try must never touch disk');

        // 7. Status & clean stop
        const stUp = JSON.parse((await runCli(['status', '--config', cfgPath, '--json'])).stdout);
        assert.equal(stUp.running, true);
        assert.equal(stUp.triesInMemory, 0);

        await runCli(['stop', '--config', cfgPath]);
        const stDown = await runCli(['status', '--config', cfgPath, '--json'], { allowFail: true });
        assert.equal(stDown.status, 3);
    } finally {
        try { await runCli(['stop', '--config', cfgPath, '--force'], { allowFail: true }); } catch { /* ignore */ }
        await new Promise(r => mockLlm.close(r));
    }
}

async function verifyReleaseTree(treeDir, { files, fakeHome, label, runTests = false, verbose = false }) {
    auditBundle(treeDir, files);
    const requiredNoticeFiles = [
        'LICENSE',
        'THIRD_PARTY_LICENSES.md',
        path.join('server', 'tokenizers', 'NOTICE'),
        path.join('server', 'tokenizers', 'LLAMA2_LICENSE.txt'),
        path.join('server', 'tokenizers', 'GEMMA_TERMS.txt'),
    ];
    for (const rel of requiredNoticeFiles) {
        assert.ok(fs.existsSync(path.join(treeDir, rel)), `${label} missing required license/notice file: ${rel}`);
    }
    if (verbose) console.log(`PASS  hygiene & license notice audit (${files.length} files, 0 leaks, 0 forbidden paths)`);

    const env = makeIsolatedEnv(fakeHome, { treeDir });

    const lintRes = spawnSync(process.execPath, [path.join(treeDir, 'tests', 'lint.mjs')], { cwd: treeDir, env, encoding: 'utf8' });
    if (lintRes.status !== 0) throw new Error(`${label} lint failed:\n${lintRes.stderr || lintRes.stdout}`);
    if (verbose) console.log(`PASS  clean-clone lint (${lintRes.stdout.trim()})`);

    if (runTests) {
        const testRes = spawnSync(process.execPath, [path.join(treeDir, 'tests', 'run_all.mjs'), '--fast'], { cwd: treeDir, env, encoding: 'utf8' });
        if (testRes.status !== 0) throw new Error(`${label} fast test suite failed:\n${testRes.stdout}\n${testRes.stderr}`);
        if (verbose) console.log('PASS  clean-clone full unit/integration/stress suite (isolated empty HOME)');
    }

    await runPlayableSmoke(treeDir, fakeHome);
    if (verbose) console.log('PASS  clean-clone playable E2E smoke (init -> start -> story turn -> Try guard -> stop)');
    return env;
}

async function buildAndVerifyImportersAddon({ workRoot, packDest }) {
    const addonSrcDir = path.join(ROOT, 'addons-src', 'importers');
    if (!fs.existsSync(addonSrcDir)) return null;

    const addonFiles = walkFiles(addonSrcDir, { skipForbidden: true });
    if (!addonFiles.length) return null;
    const violations = auditFiles(addonSrcDir, addonFiles);
    if (violations.length) {
        throw new Error(`Importers add-on hygiene audit failed:\n  - ${violations.join('\n  - ')}`);
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(addonSrcDir, 'addon.json'), 'utf8'));
    assert.equal(manifest.id, 'importers', 'addon.json id must be "importers"');
    assert.equal(manifest.license, 'MIT', 'addons-src/importers/addon.json license must be "MIT"');
    assert.equal(manifest.version, PKG.version, `addons-src/importers/addon.json version (${manifest.version}) must match package.json (${PKG.version})`);

    const stageRoot = path.join(workRoot, 'addon-stage');
    const stagePkg = path.join(stageRoot, 'importers');
    fs.mkdirSync(stagePkg, { recursive: true });
    for (const rel of addonFiles) {
        const dst = path.join(stagePkg, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(addonSrcDir, rel), dst);
    }
    // Stage root license & notice files so the standalone add-on tarball is self-contained under MIT.
    const stagedNotices = ['LICENSE', 'THIRD_PARTY_LICENSES.md'];
    for (const notice of stagedNotices) {
        fs.copyFileSync(path.join(ROOT, notice), path.join(stagePkg, notice));
    }

    const tgzName = `depart-importers-${manifest.version}.tgz`;
    const tgzPath = path.join(packDest, tgzName);
    const tarCreate = spawnSync('tar', ['-czf', tgzPath, '-C', stageRoot, 'importers'], {
        encoding: 'utf8',
        env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    if (tarCreate.status !== 0) {
        throw new Error(`Failed to pack ${tgzName}:\n${tarCreate.stderr || tarCreate.stdout}`);
    }

    const gzBuf = fs.readFileSync(tgzPath);
    const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');
    const sizeKB = (gzBuf.length / 1024).toFixed(1);

    // Verify with Depart's exact runtime extractor (`extractTarGzSafe`) + standalone dynamic import!
    const unpackDir = path.join(workRoot, 'addon-unpacked');
    extractTarGzSafe(gzBuf, unpackDir, { maxFiles: 100, maxEntries: 200, maxTotalBytes: 10 * 1024 * 1024 });
    for (const notice of stagedNotices) {
        assert.ok(fs.existsSync(path.join(unpackDir, 'importers', notice)), `Unpacked importers add-on missing importers/${notice}`);
    }
    const entryUrl = `${pathToFileURL(path.join(unpackDir, 'importers', 'index.mjs')).href}?verify=${Date.now()}`;
    const mod = await import(entryUrl);
    assert.equal(typeof mod.inspectUpload, 'function');
    assert.equal(typeof mod.buildCommitItem, 'function');
    assert.equal(typeof mod.convertStandaloneBook, 'function');

    console.log(`PASS  optional importers add-on packed & verified (${tgzName}, ${sizeKB} KB, ${addonFiles.length + stagedNotices.length} files, sha256=${sha256.slice(0, 16)}...)`);
    return { tgzName, tgzPath, sha256, sizeKB };
}

async function main() {
    const t0 = performance.now();
    const files = collectReleaseFiles();
    console.log(`== Building & verifying ${RELEASE_NAME} (${files.length} clean files) ==`);

    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-release-'));
    const verifyClone = path.join(workRoot, RELEASE_NAME);
    const fakeHome = path.join(workRoot, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });

    try {
        // 1-4. Copy clean release tree and verify hygiene, lint, tests, and playable E2E smoke
        copyTree(files, verifyClone);
        await verifyReleaseTree(verifyClone, {
            files,
            fakeHome,
            label: 'Clean-clone',
            runTests: !SKIP_TESTS,
            verbose: true,
        });

        // 5. Pack core release tarball strictly from install-manifest roots (preserving package-lock.json & .gitignore,
        //    which `npm pack` always strips and which Depart's updater requires for `isDepart()` and `npm ci`).
        const coreFiles = files.filter(isCorePackageFile);
        const packDest = VERIFY_ONLY ? path.join(workRoot, 'pack-out') : path.join(ROOT, 'dist');
        fs.mkdirSync(packDest, { recursive: true });
        const tgzName = `${RELEASE_NAME}.tgz`;
        const tgzPath = path.join(packDest, tgzName);
        const pkgStageRoot = path.join(workRoot, 'pkg-stage');
        const pkgStageDir = path.join(pkgStageRoot, 'package');
        copyTree(coreFiles, pkgStageDir);
        const tarPack = spawnSync('tar', ['-czf', tgzPath, '-C', pkgStageRoot, 'package'], {
            encoding: 'utf8',
            env: { ...process.env, COPYFILE_DISABLE: '1' },
        });
        if (tarPack.status !== 0) {
            throw new Error(`tar pack failed:\n${tarPack.stderr || tarPack.stdout}`);
        }
        assert.ok(fs.existsSync(tgzPath), `Expected packed archive at ${tgzPath}`);

        const gzBuf = fs.readFileSync(tgzPath);
        const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');
        const shaLine = `${sha256}  ${tgzName}\n`;
        const sizeMB = (gzBuf.length / (1024 * 1024)).toFixed(2);
        console.log(`PASS  release tarball packed (${tgzName}, ${sizeMB} MB, sha256=${sha256.slice(0, 16)}...)`);

        // 5b. Extract with Depart's exact runtime extractor (`extractTarGzSafe`), verify required files,
        //     run a real `applyUpdate()` dry-run from a simulated older install, and run lint + playable smoke!
        const unpackRoot = path.join(workRoot, 'unpacked');
        fs.mkdirSync(unpackRoot, { recursive: true });
        extractTarGzSafe(gzBuf, unpackRoot);
        const unpackedPkg = path.join(unpackRoot, 'package');
        for (const reqFile of ['package.json', 'package-lock.json', 'bin/depart.mjs', 'server/index.mjs', 'web/index.html']) {
            assert.ok(fs.existsSync(path.join(unpackedPkg, reqFile)), `Unpacked tarball missing required updater file: package/${reqFile}`);
        }
        for (const reqDir of RELEASE_DIRS) {
            assert.ok(fs.existsSync(path.join(unpackedPkg, reqDir)), `Unpacked tarball missing required directory: package/${reqDir}`);
        }
        const unpackedFiles = walkFiles(unpackedPkg);
        assert.equal(unpackedFiles.length, coreFiles.length, `Tarball file count (${unpackedFiles.length}) must match manifest core file count (${coreFiles.length})`);
        await verifyReleaseTree(unpackedPkg, { files: unpackedFiles, fakeHome, label: 'Unpacked tarball' });

        // Verify Depart's real `applyUpdate()` upgrades a simulated older non-git install cleanly using this exact tarball
        const simInstall = path.join(workRoot, 'upgrade-sim');
        copyTree(coreFiles, simInstall);
        const oldPkg = JSON.parse(fs.readFileSync(path.join(simInstall, 'package.json'), 'utf8'));
        oldPkg.version = '0.1.0';
        fs.writeFileSync(path.join(simInstall, 'package.json'), JSON.stringify(oldPkg, null, 2) + '\n');
        fs.mkdirSync(path.join(simInstall, 'data.noindex'), { recursive: true });
        fs.writeFileSync(path.join(simInstall, 'data.noindex', 'keep.txt'), 'preserve-user-data');
        const dlUrl = `https://github.com/j2k3k/depart/releases/download/v${PKG.version}/${tgzName}`;
        const shaUrl = `${dlUrl}.sha256`;
        const simRes = await applyUpdate({
            projectRoot: simInstall,
            downloadUrl: dlUrl,
            sha256Url: shaUrl,
            archiveName: tgzName,
            targetVersion: PKG.version,
            targetRef: `v${PKG.version}`,
            runNpmCi: null,
            fetchImpl: async (url) => {
                if (url === dlUrl) return new Response(gzBuf, { status: 200 });
                if (url === shaUrl) return new Response(shaLine, { status: 200 });
                return new Response('not found', { status: 404 });
            },
        });
        assert.equal(simRes.ok, true);
        assert.equal(simRes.version, PKG.version);
        assert.ok(fs.existsSync(path.join(simInstall, 'package-lock.json')), 'Updated install missing package-lock.json');
        assert.equal(fs.readFileSync(path.join(simInstall, 'data.noindex', 'keep.txt'), 'utf8'), 'preserve-user-data');
        console.log(`PASS  unpacked .tgz parity & real applyUpdate() verified (${unpackedFiles.length} files, lint + playable smoke)`);

        // 5c. Pack & verify optional External Importers add-on (`depart-importers-<ver>.tgz`, excluded from core bundle)
        const addonArtifact = await buildAndVerifyImportersAddon({ workRoot, packDest });

        if (!VERIFY_ONLY) {
            const distFolder = path.join(ROOT, 'dist', RELEASE_NAME);
            copyTree(coreFiles, distFolder);
            fs.writeFileSync(`${tgzPath}.sha256`, shaLine);
            if (addonArtifact) {
                fs.writeFileSync(`${addonArtifact.tgzPath}.sha256`, `${addonArtifact.sha256}  ${addonArtifact.tgzName}\n`);
            }
            console.log(`\nRelease artifacts ready in dist/:`);
            console.log(`  Folder  : ${distFolder}`);
            console.log(`  Tarball : ${tgzPath} (${sizeMB} MB)`);
            console.log(`  SHA-256 : ${tgzPath}.sha256`);
            if (addonArtifact) {
                console.log(`  Add-on  : ${addonArtifact.tgzPath} (${addonArtifact.sizeKB} KB)`);
                console.log(`  Add-on SHA-256 : ${addonArtifact.tgzPath}.sha256`);
            }
        }

        // 6. Optional read-only git history advisory for clean first push (generic patterns only)
        try {
            const historyHits = execFileSync(
                'git',
                ['-C', ROOT, 'log', '--all', '-G', 'tail[0-9a-f]{4,}\\.ts\\.net', '--oneline'],
                { encoding: 'utf8' },
            ).trim();
            if (historyHits) {
                console.log('\n[Advisory] Earlier local dev commits in git history match private tailnet patterns.');
                console.log('When pushing to a shared GitLab/GitHub repo for the first time, push a clean single-commit orphan branch:');
                console.log('  git checkout --orphan release-v0.1.0 && git commit -m "Initial release of Depart v0.1.0" && git push origin release-v0.1.0:main');
            }
        } catch { /* not a git repo */ }

        console.log(`\nALL RELEASE CHECKS PASSED in ${((performance.now() - t0) / 1000).toFixed(2)}s`);
    } finally {
        fs.rmSync(workRoot, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(`\nFAIL  ${err?.stack || err?.message || err}`);
    process.exit(1);
});
