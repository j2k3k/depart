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
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_PATH_RES, auditFiles } from './hygiene-rules.mjs';
import { runNpmSync } from '../server/platform.mjs';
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
const RELEASE_ROOTS = [...MANIFEST.appDirs, ...MANIFEST.appFiles];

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
    if (verbose) console.log(`PASS  hygiene audit (${files.length} files, 0 leaks, 0 forbidden paths)`);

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

async function main() {
    const t0 = performance.now();
    const files = collectReleaseFiles();
    console.log(`== Building & verifying ${RELEASE_NAME} (${files.length} clean files) ==`);

    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-release-'));
    const verifyClone = path.join(workRoot, RELEASE_NAME);
    const fakeHome = path.join(workRoot, 'home');
    const npmCache = path.join(workRoot, 'npm-cache');
    fs.mkdirSync(fakeHome, { recursive: true });

    try {
        // 1-4. Copy clean release tree and verify hygiene, lint, tests, and playable E2E smoke
        copyTree(files, verifyClone);
        const isolatedEnv = await verifyReleaseTree(verifyClone, {
            files,
            fakeHome,
            label: 'Clean-clone',
            runTests: !SKIP_TESTS,
            verbose: true,
        });

        // 5. Verify npm pack allowlist & emit dist/ artifacts (unless --verify-only)
        const packDest = VERIFY_ONLY ? path.join(workRoot, 'pack-out') : path.join(ROOT, 'dist');
        fs.mkdirSync(packDest, { recursive: true });
        const packArgs = ['pack', '--pack-destination', packDest, '--cache', npmCache];
        let packOut;
        try {
            packOut = runNpmSync(packArgs, { cwd: verifyClone, env: isolatedEnv, encoding: 'utf8' });
        } catch (err) {
            throw new Error(`npm pack failed:\n${err?.stderr || err?.stdout || err?.message || err}`);
        }
        const tgzName = String(packOut || '').trim().split(/\r?\n/).pop().trim();
        const tgzPath = path.join(packDest, tgzName);
        assert.ok(fs.existsSync(tgzPath), `Expected packed archive at ${tgzPath}`);

        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tgzPath)).digest('hex');
        const sizeMB = (fs.statSync(tgzPath).size / (1024 * 1024)).toFixed(2);
        console.log(`PASS  npm tarball packed (${tgzName}, ${sizeMB} MB, sha256=${sha256.slice(0, 16)}...)`);

        // 5b. Unpack actual tarball and verify hygiene, lint, and playable E2E smoke on the shipped artifact!
        const unpackRoot = path.join(workRoot, 'unpacked');
        fs.mkdirSync(unpackRoot, { recursive: true });
        const tarRes = spawnSync('tar', ['-xzf', tgzPath, '-C', unpackRoot], { encoding: 'utf8' });
        if (tarRes.status !== 0) throw new Error(`Failed to extract ${tgzName}:\n${tarRes.stderr || tarRes.stdout}`);
        const unpackedPkg = path.join(unpackRoot, 'package');
        assert.ok(fs.existsSync(path.join(unpackedPkg, 'package.json')), 'Unpacked tarball missing package/package.json');
        const unpackedFiles = walkFiles(unpackedPkg);
        await verifyReleaseTree(unpackedPkg, { files: unpackedFiles, fakeHome, label: 'Unpacked tarball' });
        console.log(`PASS  unpacked .tgz parity verified (${unpackedFiles.length} files, lint + playable smoke)`);

        if (!VERIFY_ONLY) {
            const distFolder = path.join(ROOT, 'dist', RELEASE_NAME);
            copyTree(files, distFolder);
            fs.writeFileSync(`${tgzPath}.sha256`, `${sha256}  ${tgzName}\n`);
            console.log(`\nRelease artifacts ready in dist/:`);
            console.log(`  Folder  : ${distFolder}`);
            console.log(`  Tarball : ${tgzPath} (${sizeMB} MB)`);
            console.log(`  SHA-256 : ${tgzPath}.sha256`);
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
