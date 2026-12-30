/**
 * Depart Multi-Account & Accessible Auth Test Suite.
 *
 * Verifies:
 *  1. Pure-Node async scrypt (N=32768, r=8, p=3, maxmem=64 MiB), auto-rehash, admin-configurable
 *     passwordMinLength, username-in-password rejection, max-2 concurrency semaphore (429), dummy verify.
 *  2. 3-file Gate persistence (state.json v2, sessions.json, pair.json v2), v1 -> v2 migration
 *     preserving userId/default-user/passkeys/sessions, state.lock, retiredHandles & collision suffixing,
 *     and backup.mjs excluding transient Gate files.
 *  3. Signed Gate <-> Depart HMAC boundary (X-Depart-Gate-Auth, anon PUBLIC_PATHS, unsigned non-loopback 403,
 *     X-Depart-Account 409 account-changed, member RBAC 403, /api/_admin/gate/* rejecting signed Gate requests).
 *  4. Multi-account Gate password login, uniform 403, per-username LRU backoff, self-service password change
 *     revoking other sessions & active streams, Tailscale header trust, WebAuthn userHandle & 409 pair-needed.
 *  5. Multi-tenant data/SSE/Try/Voice/Painter isolation, single-lane FIFO GPU queue (depart-status: queued +
 *     clean queued abort), and live CLI (`depart gate user ...`) via loopback admin IPC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import { createDepartServer } from '../server/app.mjs';
import { resolveConfig } from '../server/config.mjs';
import { pidFilePath } from '../server/platform.mjs';
import { createEncryptedBackup, restoreEncryptedBackup } from '../server/backup.mjs';
import {
    SCRYPT_MAXMEM,
    ScryptBusyError,
    clampPasswordMinLength,
    handleFromUsername,
    hashPassword,
    isReservedHandle,
    isValidHandle,
    isValidUsername,
    parsePasswordHash,
    validatePassword,
    verifyPassword,
    verifyPasswordDummy,
} from '../server/gate/password.mjs';
import {
    acquireStateLock,
    createGateStore,
    lockFilePath,
    parseStateFile,
    sessionsFilePath,
} from '../server/gate/store.mjs';
import {
    createPairingCode,
    pairFilePath,
    verifyAndConsumePairingCode,
} from '../server/gate/pairing.mjs';
import {
    buildSignedGateHeaders,
    signGateIdentity,
    verifyGateIdentity,
} from '../server/gate/identity.mjs';
import { createPainter } from '../server/relay/painter.mjs';
import { rawHttpReq as rawHttp, startTestServer, withMockGlobals, makeMemoryStorage } from './lib/fixtures.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(TESTS_DIR, '../bin/depart.mjs');

function extractCookie(headers) {
    const raw = Array.isArray(headers['set-cookie']) ? headers['set-cookie'][0] : headers['set-cookie'];
    return String(raw || '').split(';')[0];
}

test('gate/password.mjs: async scrypt cost, configurable minLength, NFC, username guard, auto-rehash & max-2 semaphore', async () => {
    assert.equal(clampPasswordMinLength(undefined), 12);
    assert.equal(clampPasswordMinLength(6), 6);
    assert.equal(clampPasswordMinLength(2), 4);
    assert.equal(clampPasswordMinLength(500), 128);

    assert.equal(validatePassword('short', { minLength: 12 }).ok, false);
    assert.equal(validatePassword('short6', { minLength: 6 }).ok, true);
    assert.equal(validatePassword('my alice passphrase', { minLength: 8, username: 'alice' }).ok, false);
    assert.equal(validatePassword('correct horse battery staple', { minLength: 12, username: 'alice' }).ok, true);

    assert.equal(isValidUsername('alice'), true);
    assert.equal(isValidUsername('alice.smith_2'), true);
    assert.equal(isValidUsername('a'), false);
    assert.equal(isValidUsername('../evil'), false);
    assert.equal(isValidHandle('default-user'), true);
    assert.equal(isValidHandle('_depart-gate'), false);
    assert.equal(isReservedHandle('_depart-gate'), true);
    assert.equal(handleFromUsername('Alice.Smith'), 'alice-smith');

    // Hash + parse + NFC verify
    const nfcPass = 'caf\u00e9 lantern midnight';
    const nfdPass = 'cafe\u0301 lantern midnight';
    const hashed = await hashPassword(nfcPass, { username: 'alice' });
    const parsed = parsePasswordHash(hashed);
    assert.equal(parsed.N, 32768);
    assert.equal(parsed.r, 8);
    assert.equal(parsed.p, 3);
    const okRes = await verifyPassword(nfdPass, hashed);
    assert.equal(okRes.ok, true, 'NFC normalization must match composed & decomposed forms');
    assert.equal(okRes.needsRehash, false);
    assert.equal((await verifyPassword('wrong password value', hashed)).ok, false);
    assert.equal((await verifyPasswordDummy('anything')).ok, false);

    // Lower-cost valid hash triggers needsRehash: true
    const salt = crypto.randomBytes(16);
    const dk = crypto.scryptSync('legacy-cost-pass', salt, 64, { N: 16384, r: 8, p: 1, maxmem: SCRYPT_MAXMEM });
    const olderHash = `scrypt$v=1$16384$8$1$${salt.toString('base64url')}$${dk.toString('base64url')}`;
    const oldCheck = await verifyPassword('legacy-cost-pass', olderHash);
    assert.equal(oldCheck.ok, true);
    assert.equal(oldCheck.needsRehash, true);

    // Max-2 concurrency semaphore -> 3rd simultaneous derivation throws ScryptBusyError (429 Retry-After: 1)
    const p1 = hashPassword('parallel-one-passphrase');
    const p2 = hashPassword('parallel-two-passphrase');
    let thirdErr = null;
    try {
        await hashPassword('parallel-three-passphrase');
    } catch (err) {
        thirdErr = err;
    }
    await Promise.all([p1, p2]);
    assert.ok(thirdErr instanceof ScryptBusyError, '3rd simultaneous scrypt call must throw ScryptBusyError');
    assert.equal(thirdErr.status, 429);
    assert.equal(thirdErr.retryAfter, 1);
});

test('gate/store.mjs & backup.mjs: v1->v2 migration, 3-file persistence, state.lock, session caps, retiredHandles, and backup exclusions', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-store-v2-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const gateDir = path.join(tmp, '_depart-gate');
    fs.mkdirSync(gateDir, { recursive: true });
    const statePath = path.join(gateDir, 'state.json');

    // 1. Seed v1 state with existing userId, passkey, owner hash, and active session
    const v1Raw = JSON.stringify({
        version: 1,
        userId: 'existing-iphone-uid-42',
        idleMinutes: 60,
        owner: 'a'.repeat(64),
        credentials: [{ id: 'iphone-cred-1', alg: -7, jwk: {}, signCount: 3, transports: ['internal'], created: 100, lastUsed: 200, label: 'iPhone', rpId: 'host.ts.net' }],
        sessions: [{ hash: 'b'.repeat(64), created: Date.now() - 1000, lastActive: Date.now(), passwordAt: 0, passkeyAt: Date.now() }],
    });
    fs.writeFileSync(statePath, v1Raw, { mode: 0o600 });

    const parsed = parseStateFile(statePath, v1Raw);
    assert.equal(parsed.migrated, true);
    assert.equal(parsed.state.version, 2);
    assert.equal(parsed.state.accounts[0].id, 'existing-iphone-uid-42');
    assert.equal(parsed.state.accounts[0].handle, 'default-user');
    assert.equal(parsed.state.accounts[0].role, 'admin');
    assert.equal(parsed.state.accounts[0].tailscaleLoginHash, 'a'.repeat(64));
    assert.equal(parsed.migratedSessions.length, 1);

    // 2. Opening store migrates state.json -> v2, writes sessions.json, and holds state.lock
    const store = createGateStore({ statePath, log: () => {} });
    assert.equal(fs.existsSync(lockFilePath(statePath)), true);
    assert.equal(fs.existsSync(sessionsFilePath(statePath)), true);
    assert.equal(store.sessions.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).version, 2);

    // Concurrent lock acquisition fails closed while live PID holds lock
    assert.throws(() => acquireStateLock(statePath), (err) => err?.code === 'STATE_LOCKED');

    // 3. Session cap enforcement (10 per account, 100 global)
    const adminId = store.state.accounts[0].id;
    const nowT = Date.now();
    for (let i = 0; i < 14; i++) {
        store.sessions.push({ hash: crypto.randomBytes(32).toString('hex'), accountId: adminId, created: nowT + i, lastActive: nowT + i, passwordAt: 0, passkeyAt: 0, pairAt: 0 });
    }
    store.saveSessionsNow();
    assert.equal(store.sessions.length, 10, 'Per-account active sessions must cap at 10');

    // 4. retiredHandles & disk directory collision auto-suffixing
    fs.mkdirSync(path.join(tmp, 'alice'), { recursive: true });
    store.state.retiredHandles.push('alice-2');
    assert.equal(store.allocateHandle('alice', tmp), 'alice-3', 'allocateHandle must skip existing disk folders and retiredHandles');

    // 5. Encrypted backup includes state.json (durable) and excludes sessions.json, pair.json, state.lock
    createPairingCode({ statePath, accountId: adminId, kind: 'repair' });
    assert.equal(fs.existsSync(pairFilePath(statePath)), true);
    const archivePath = path.join(tmp, 'gate.departbak');
    createEncryptedBackup({ dataDir: tmp, outFile: archivePath, passphrase: 'backup-secret-passphrase' });
    const restoredDir = path.join(tmp, 'restored');
    restoreEncryptedBackup({ archivePath, destDir: restoredDir, passphrase: 'backup-secret-passphrase' });
    assert.equal(fs.existsSync(path.join(restoredDir, '_depart-gate', 'state.json')), true, 'Durable state.json must be backed up');
    assert.equal(fs.existsSync(path.join(restoredDir, '_depart-gate', 'sessions.json')), false, 'Transient sessions.json must be excluded from backups');
    assert.equal(fs.existsSync(path.join(restoredDir, '_depart-gate', 'pair.json')), false, 'Transient pair.json must be excluded from backups');
    assert.equal(fs.existsSync(path.join(restoredDir, '_depart-gate', 'state.lock')), false, 'Transient state.lock must be excluded from backups');

    store.close();
    assert.equal(fs.existsSync(lockFilePath(statePath)), false, 'store.close() must release state.lock');

    // 6. Stale dead-PID lock is reclaimed cleanly
    fs.writeFileSync(lockFilePath(statePath), JSON.stringify({ pid: 99999999, token: 'stale', created: 1 }), { mode: 0o600 });
    const reclaimed = acquireStateLock(statePath);
    reclaimed.release();
    assert.equal(fs.existsSync(lockFilePath(statePath)), false);
});

test('config.mjs & identity.mjs: passwordMinLength config/env, unknown gate key warnings, HMAC signing/skew/tamper verification', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-cfg-gate-'));
    try {
        const cfgFile = path.join(tmp, 'config.json');
        fs.writeFileSync(cfgFile, JSON.stringify({
            gate: { enabled: true, passwordMinLength: 8, bogusOption: true },
        }));
        const cfg = resolveConfig({ projectRoot: tmp, configPath: cfgFile, env: {} });
        assert.equal(cfg.gate.passwordMinLength, 8);
        assert.ok(cfg.configWarnings.some(w => /gate\.bogusOption/.test(w)), 'Unknown gate keys must emit a warning');

        const envCfg = resolveConfig({ projectRoot: tmp, configPath: cfgFile, env: { DEPART_GATE_PASSWORD_MIN_LENGTH: '16' } });
        assert.equal(envCfg.gate.passwordMinLength, 16);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    const secret = crypto.randomBytes(32).toString('base64url');
    const fixedNow = 1_700_000_000_000;
    const header = signGateIdentity({
        secret,
        method: 'POST',
        originalUrl: '/api/chats/save?x=1',
        accountId: 'acc-1',
        handle: 'alice',
        role: 'member',
        username: 'alice',
        now: () => fixedNow,
    });
    assert.equal(verifyGateIdentity({
        secret, header, method: 'POST', originalUrl: '/api/chats/save?x=1',
        accountId: 'acc-1', handle: 'alice', role: 'member', username: 'alice', now: () => fixedNow + 10_000,
    }), true);
    assert.equal(verifyGateIdentity({
        secret, header, method: 'GET', originalUrl: '/api/chats/save?x=1',
        accountId: 'acc-1', handle: 'alice', role: 'member', username: 'alice', now: () => fixedNow,
    }), false, 'Tampered method must fail MAC verification');
    assert.equal(verifyGateIdentity({
        secret, header, method: 'POST', originalUrl: '/api/chats/save?x=1',
        accountId: 'acc-1', handle: 'default-user', role: 'admin', username: 'admin', now: () => fixedNow,
    }), false, 'Tampered handle/role must fail MAC verification');
    assert.equal(verifyGateIdentity({
        secret, header, method: 'POST', originalUrl: '/api/chats/save?x=1',
        accountId: 'acc-1', handle: 'alice', role: 'member', username: 'alice', now: () => fixedNow + 35_000,
    }), false, 'Expired MAC beyond +-30s must fail verification');
});

test('Multi-account end-to-end: signed boundary, RBAC, isolation, SSE partition, FIFO GPU queue, WebAuthn userHandle, Tailscale pin, password lifecycle & live CLI', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-multi-e2e-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Slow-controllable streaming mock KoboldCpp to verify FIFO foreground queueing + clean queued abort
    let holdFirstGen = null;
    let notifyFirstStarted = null;
    const firstStarted = new Promise(r => { notifyFirstStarted = r; });
    const kcppServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* empty */ }
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: 'koboldcpp/Gem-31B-Test' }));
            }
            if (req.url === '/props') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: 1 }));
            }
            if (req.url === '/api/extra/abort') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true }));
            }
            if (req.url === '/v1/completions') {
                const prompt = String(body?.prompt || '');
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
                if (prompt.includes('HOLD_TURN_ONE')) {
                    res.write(`data: ${JSON.stringify({ choices: [{ text: 'First turn ' }] })}\n\n`);
                    notifyFirstStarted?.();
                    await holdFirstGen;
                    res.write(`data: ${JSON.stringify({ choices: [{ text: 'completed cleanly.' }] })}\n\n`);
                    return res.end('data: [DONE]\n\n');
                }
                res.write(`data: ${JSON.stringify({ choices: [{ text: 'Queued second turn completed cleanly.' }] })}\n\n`);
                return res.end('data: [DONE]\n\n');
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => kcppServer.listen(0, '127.0.0.1', r));
    const kcpp = {
        port: kcppServer.address().port,
        close: () => {
            kcppServer.closeAllConnections?.();
            return new Promise(r => kcppServer.close(r));
        },
    };
    t.after(() => kcpp.close());

    let clock = Date.now();
    const shutdownToken = crypto.randomBytes(24).toString('hex');
    const { srv, port: appPort } = await startTestServer(t, {
        prefix: 'dep-multi-srv-',
        dataRoot: tmp,
        kcppPort: kcpp.port,
        protectTries: false,
        defaults: { playerName: 'HostPlayerName' },
        shutdownToken,
        gate: {
            enabled: true,
            separateProcess: false,
            port: 0,
            hosts: ['depart-multi.example.ts.net'],
            statePath: path.join(tmp, '_depart-gate', 'state.json'),
            passwordMinLength: 8,
            tailscaleServe: true,
            now: () => clock,
            streamCheckMs: 30,
            log: () => {},
        },
    });
    const gate = srv.getGate();
    const gatePort = gate.server.address().port;

    // 1. Direct trust-boundary enforcement on Depart port
    // Non-loopback host without Gate signature -> 403
    assert.equal((await rawHttp(appPort, 'GET', '/api/ping', { host: 'depart-multi.example.ts.net' })).status, 403);
    // Loopback with spoofed proxy / Tailscale headers -> 403
    assert.equal((await rawHttp(appPort, 'GET', '/api/ping', { host: `127.0.0.1:${appPort}`, 'x-forwarded-for': '1.2.3.4' })).status, 403);
    assert.equal((await rawHttp(appPort, 'GET', '/api/ping', { host: `127.0.0.1:${appPort}`, 'tailscale-user-login': 'spoof@ts' })).status, 403);
    // Signed anon request allowed on /manifest.json (PUBLIC_PATHS), rejected 401 on /api/ping
    const anonManifestHdrs = buildSignedGateHeaders({
        secret: srv.gateProxySecret, method: 'GET', originalUrl: '/manifest.json', account: null,
    });
    assert.equal((await rawHttp(appPort, 'GET', '/manifest.json', { host: 'depart-multi.example.ts.net', ...anonManifestHdrs })).status, 200);
    const anonPingHdrs = buildSignedGateHeaders({
        secret: srv.gateProxySecret, method: 'GET', originalUrl: '/api/ping', account: null,
    });
    assert.equal((await rawHttp(appPort, 'GET', '/api/ping', { host: 'depart-multi.example.ts.net', ...anonPingHdrs })).status, 403);

    // 2. Provision admin password & invite alice (member) via adminHandle
    assert.equal((await gate.adminHandle('user-password', { username: 'admin', password: 'host-master-passphrase' })).ok, true);
    const addAlice = await gate.adminHandle('user-add', {
        username: 'alice',
        role: 'member',
        password: 'wanderer-lantern-pass',
        tailscaleLogin: 'alice@tailnet.test',
    });
    assert.equal(addAlice.ok, true);
    assert.equal(addAlice.account.handle, 'alice');
    assert.equal(addAlice.account.role, 'member');

    const gPost = (p, body, extra = {}) => rawHttp(gatePort, 'POST', p, {
        host: 'depart-multi.example.ts.net',
        origin: 'https://depart-multi.example.ts.net',
        ...extra,
    }, body);
    const gGet = (p, extra = {}) => rawHttp(gatePort, 'GET', p, {
        host: 'depart-multi.example.ts.net',
        ...extra,
    });

    // 3. Anti-enumeration & Tailscale pin check AFTER scrypt: identical 403 for unknown, wrong pass, and wrong Tailscale login
    const unknownLogin = await gPost('/__gate/password/verify', { username: 'nobody', password: 'some-password' });
    const wrongPass = await gPost('/__gate/password/verify', { username: 'alice', password: 'wrong-password' }, { 'tailscale-user-login': 'alice@tailnet.test' });
    const wrongTs = await gPost('/__gate/password/verify', { username: 'alice', password: 'wanderer-lantern-pass' }, { 'tailscale-user-login': 'mallory@tailnet.test' });
    assert.equal(unknownLogin.status, 403);
    assert.equal(wrongPass.status, 403);
    assert.equal(wrongTs.status, 403);
    assert.equal(unknownLogin.json.error, "That username and password don't match.");
    assert.equal(wrongPass.json.error, unknownLogin.json.error);
    assert.equal(wrongTs.json.error, unknownLogin.json.error);

    // Per-username throttle: locking out "ghost" does NOT throttle "admin"
    for (let i = 0; i < 6; i++) {
        await gPost('/__gate/password/verify', { username: 'ghost', password: 'wrong-password' });
    }
    const ghostLocked = await gPost('/__gate/password/verify', { username: 'ghost', password: 'wrong-password' });
    assert.equal(ghostLocked.status, 429);
    assert.ok(Number(ghostLocked.headers['retry-after']) >= 50, '429 password lockout must include Retry-After');

    // Sign in as admin (TOFU-pins admin@tailnet.test) and alice (matches alice@tailnet.test)
    const adminLogin = await gPost('/__gate/password/verify', { username: 'admin', password: 'host-master-passphrase' }, { 'tailscale-user-login': 'admin@tailnet.test' });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.handle, 'default-user');
    assert.equal(adminLogin.json.role, 'admin');
    const adminCookie = extractCookie(adminLogin.headers);

    const aliceLogin = await gPost('/__gate/password/verify', { username: 'alice', password: 'wanderer-lantern-pass' }, { 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(aliceLogin.status, 200);
    assert.equal(aliceLogin.json.handle, 'alice');
    assert.equal(aliceLogin.json.role, 'member');
    const aliceCookie = extractCookie(aliceLogin.headers);

    // 4. Shared-device X-Depart-Account mismatch -> 409 account-changed
    const mismatch = await gGet('/api/stories', {
        cookie: aliceCookie,
        'tailscale-user-login': 'alice@tailnet.test',
        'x-depart-account': 'default-user',
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'account-changed');

    // 5. RBAC, /api/ping defaultPlayerName scoping, scrubbed /health, /models, /props, and /api/_admin/gate/* rejection through Gate
    const adminPing = await gGet('/api/ping', { cookie: adminCookie, 'tailscale-user-login': 'admin@tailnet.test' });
    assert.equal(adminPing.json.defaultPlayerName, 'HostPlayerName');
    assert.equal(adminPing.json.user.isAdmin, true);
    assert.equal(adminPing.json.multiAccount, true);

    const alicePing = await gGet('/api/ping', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(alicePing.json.defaultPlayerName, 'Traveler', 'Members must NEVER inherit admin playerName');
    assert.equal(alicePing.json.user.isAdmin, false);

    assert.equal((await gGet('/api/setup/status', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' })).status, 403);
    assert.equal((await gPost('/api/relay/models/switch', { model: 'x' }, { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' })).status, 403);
    assert.equal((await gGet('/api/setup/status', { cookie: adminCookie, 'tailscale-user-login': 'admin@tailnet.test' })).status, 200);

    // /api/_admin/gate/* is blocked both through Gate AND when signed via Gate proxySecret directly
    assert.equal((await gPost('/api/_admin/gate/status', {}, {
        cookie: adminCookie,
        'tailscale-user-login': 'admin@tailnet.test',
        authorization: `Bearer ${shutdownToken}`,
    })).status, 403);
    const directSignedAdminHdrs = buildSignedGateHeaders({
        secret: srv.gateProxySecret,
        method: 'POST',
        originalUrl: '/api/_admin/gate/status',
        account: gate.state.accounts[0],
    });
    assert.equal((await rawHttp(appPort, 'POST', '/api/_admin/gate/status', {
        host: `127.0.0.1:${appPort}`,
        authorization: `Bearer ${shutdownToken}`,
        ...directSignedAdminHdrs,
    }, {})).status, 403, 'Signed Gate request must NEVER access /api/_admin/gate/*');

    // Admin opens a private Try -> member /health must scrub kvTelemetry & report only member's own triesInMemory (0)
    const adminTry = srv.getRelay().memory.create('default-user', { avatar: 'AdminChar.png', file: 'AdminTrySecret', isolated: true });
    const aliceHealth = await gGet('/api/relay/health', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(aliceHealth.status, 200);
    assert.equal(aliceHealth.json.kvTelemetry, null, 'Member /health must scrub kvTelemetry');
    assert.equal(aliceHealth.json.triesInMemory, 0, 'Member /health must never count another account\'s open Tries');
    assert.equal(aliceHealth.json.frontDoor?.active, undefined, 'Member /health must omit frontDoor.active');
    srv.getRelay().memory.drop('default-user', adminTry.file, adminTry.avatar);

    const aliceModels = await gGet('/api/relay/models', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(aliceModels.status, 200);
    assert.equal(aliceModels.json.canSwitch, false);

    // 6. Strict multi-tenant storage, images, characters, and SSE partition
    await gPost('/api/characters/create', { name: 'AdminChar' }, { cookie: adminCookie, 'tailscale-user-login': 'admin@tailnet.test' });
    await gPost('/api/chats/save', {
        avatar_url: 'AdminChar.png', file_name: 'AdminSecret',
        chat: [{ chat_metadata: { depart: { title: 'AdminSecret' } } }, { is_user: false, mes: 'ADMIN_SECRET_PROSE' }],
    }, { cookie: adminCookie, 'tailscale-user-login': 'admin@tailnet.test' });

    await gPost('/api/characters/create', { name: 'AliceChar' }, { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    await gPost('/api/chats/save', {
        avatar_url: 'AliceChar.png', file_name: 'AliceStory',
        chat: [{ chat_metadata: { depart: { title: 'AliceStory' } } }, { is_user: false, mes: 'ALICE_PROSE' }],
    }, { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });

    const aliceLib = await gGet('/api/stories', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(aliceLib.json.stories.length, 1);
    assert.equal(aliceLib.json.stories[0].file, 'AliceStory');
    assert.equal(JSON.stringify(aliceLib.json).includes('ADMIN_SECRET'), false);
    assert.equal((await gGet('/characters/AdminChar.png', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' })).status, 404);

    // Partitioned SSE: admin save notifies ONLY admin, NEVER alice
    const openUserSse = (cookie, tsLogin) => new Promise((resolve, reject) => {
        const chunks = [];
        const req = http.request({
            host: '127.0.0.1', port: gatePort, method: 'GET', path: '/api/events',
            headers: { host: 'depart-multi.example.ts.net', cookie, 'tailscale-user-login': tsLogin, accept: 'text/event-stream' },
        }, (res) => {
            res.setEncoding('utf8');
            res.on('data', d => chunks.push(d));
            resolve({ status: res.statusCode, text: () => chunks.join(''), close: () => req.destroy() });
        });
        req.on('error', reject);
        req.end();
    });
    const adminSse = await openUserSse(adminCookie, 'admin@tailnet.test');
    const aliceSse = await openUserSse(aliceCookie, 'alice@tailnet.test');
    t.after(() => { adminSse.close(); aliceSse.close(); });
    await new Promise(r => setTimeout(r, 30));

    await gPost('/api/chats/save', {
        avatar_url: 'AdminChar.png', file_name: 'AdminSecret2',
        chat: [{ chat_metadata: { depart: { title: 'AdminSecret2' } } }, { is_user: false, mes: 'Private admin beat.' }],
    }, { cookie: adminCookie, 'tailscale-user-login': 'admin@tailnet.test' });
    await new Promise(r => setTimeout(r, 40));
    assert.match(adminSse.text(), /event: story-saved/);
    assert.equal(aliceSse.text().includes('event: story-saved'), false, 'Admin story-saved SSE must NEVER leak to Alice');

    // Global model-changed broadcasts to both
    srv.eventBus.publish('model-changed', {});
    await new Promise(r => setTimeout(r, 40));
    assert.match(adminSse.text(), /event: model-changed/);
    assert.match(aliceSse.text(), /event: model-changed/);

    // 7. Single-lane GPU queue: Alice receives immediate HTTP 202 Accepted JSON `{ id, state: 'queued', bytes: 0 }`
    //    while Admin holds GPU, and aborting a 3rd queued turn cleans up WITHOUT aborting Admin's active turn!
    let releaseFirst;
    holdFirstGen = new Promise(r => { releaseFirst = r; });

    const adminTurnP = gPost('/api/relay/start?id=fifoAdmin1&avatar=AdminChar.png&chat=AdminSecret', {
        api_type: 'koboldcpp', stream: true, prompt: 'HOLD_TURN_ONE',
    }, { cookie: adminCookie, 'tailscale-user-login': 'admin@tailnet.test' });
    await firstStarted;

    // 7a. Alice queues a turn -> returns 202 Accepted JSON; aborting while queued MUST NOT abort Admin's active turn!
    const abortedRes = await gPost('/api/relay/start?id=fifoAbort3&avatar=AliceChar.png&chat=AliceOther', {
        api_type: 'koboldcpp', stream: true, prompt: 'QUEUED_ABORT_THREE',
    }, { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(abortedRes.status, 202, 'Queued turn must return HTTP 202 Accepted');
    assert.equal(abortedRes.json?.id, 'fifoAbort3');
    assert.equal(abortedRes.json?.state, 'queued');
    assert.equal(abortedRes.json?.bytes, 0);
    await gPost('/api/relay/abort?id=fifoAbort3', {}, { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    const abortStatus = await gGet('/api/relay/status?id=fifoAbort3', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.ok(['aborted', 'missing'].includes(abortStatus.json?.state), `Aborted queued turn must leave queue (got ${abortStatus.json?.state})`);

    // 7b. Alice queues a real turn while Admin still holds GPU -> receives 202 JSON, then streams 1:1 via /stream after Admin finishes!
    const aliceStartRes = await gPost('/api/relay/start?id=fifoAlice1&avatar=AliceChar.png&chat=AliceStory', {
        api_type: 'koboldcpp', stream: true, prompt: 'QUEUED_TURN_TWO',
    }, { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(aliceStartRes.status, 202, 'Queued turn must return HTTP 202 Accepted');
    assert.equal(aliceStartRes.json?.state, 'queued');
    assert.equal(aliceStartRes.json?.bytes, 0);
    const aliceStreamP = gGet('/api/relay/stream?id=fifoAlice1&from=0', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' });

    releaseFirst();
    const [adminTurnRes, aliceStreamRes] = await Promise.all([adminTurnP, aliceStreamP]);
    assert.equal(adminTurnRes.status, 200);
    assert.ok(adminTurnRes.text.includes('First turn ') && adminTurnRes.text.includes('completed cleanly.'), 'Aborting a queued waiter must NOT abort the active user');
    assert.equal(aliceStreamRes.status, 200);
    assert.equal(aliceStreamRes.text.includes('event: depart-status'), false, 'Stream must never emit unbuffered depart-status frames');
    assert.match(aliceStreamRes.text, /Queued second turn completed cleanly\./);

    // 8. Self-service password change revokes all OTHER sessions of Alice & rotates current; remove password requires >= 1 passkey
    const aliceLogin2 = await gPost('/__gate/password/verify', { username: 'alice', password: 'wanderer-lantern-pass' }, { 'tailscale-user-login': 'alice@tailnet.test' });
    const aliceCookie2 = extractCookie(aliceLogin2.headers);
    const pwSet = await gPost('/__gate/password/set', {
        currentPassword: 'wanderer-lantern-pass',
        newPassword: 'harbor-moonlight-pass',
    }, { cookie: aliceCookie2, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(pwSet.status, 200);
    const aliceCookieRotated = extractCookie(pwSet.headers);
    assert.notEqual(aliceCookieRotated, aliceCookie2);
    assert.equal((await gGet('/api/ping', { cookie: aliceCookie, 'tailscale-user-login': 'alice@tailnet.test' })).status, 401, 'Other session must be revoked on password change');
    assert.equal((await gGet('/api/ping', { cookie: aliceCookie2, 'tailscale-user-login': 'alice@tailnet.test' })).status, 401, 'Pre-rotation session must be revoked');
    assert.equal((await gGet('/api/ping', { cookie: aliceCookieRotated, 'tailscale-user-login': 'alice@tailnet.test' })).status, 200);

    // Removing password with 0 passkeys -> 400
    const rmPwFail = await gPost('/__gate/password/remove', {}, { cookie: aliceCookieRotated, 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(rmPwFail.status, 400);

    // 9. WebAuthn multi-account userHandle enforcement (valid EC P-256 signature with wrong userHandle -> 403!)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const credId = 'ec-cred-alice-1';
    const aliceAcct = gate.state.accounts.find(a => a.username === 'alice');
    aliceAcct.credentials.push({
        id: credId, alg: -7, jwk, signCount: 0, transports: ['internal'],
        created: clock, lastUsed: null, label: 'iPhone', rpId: 'depart-multi.example.ts.net',
    });
    gate.store.saveStateNow();

    // Conditional autofill returns empty allowCredentials; modal returns host-matching creds
    const condOpts = await gPost('/__gate/auth/options', { conditional: true }, { 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(condOpts.status, 200);
    assert.deepEqual(condOpts.json.allowCredentials, []);

    const modalOpts = await gPost('/__gate/auth/options', {}, { 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(modalOpts.status, 200);
    assert.equal(modalOpts.json.allowCredentials[0].id, credId);

    const signAssertion = (challenge) => {
        const clientDataJSON = Buffer.from(JSON.stringify({
            type: 'webauthn.get',
            challenge,
            origin: 'https://depart-multi.example.ts.net',
            crossOrigin: false,
        }));
        const rpIdHash = crypto.createHash('sha256').update('depart-multi.example.ts.net').digest();
        const flags = Buffer.from([0x05]); // UP | UV
        const counter = Buffer.alloc(4);
        counter.writeUInt32BE(1, 0);
        const authenticatorData = Buffer.concat([rpIdHash, flags, counter]);
        const clientHash = crypto.createHash('sha256').update(clientDataJSON).digest();
        const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, clientHash]), privateKey);
        return {
            id: credId,
            clientDataJSON: clientDataJSON.toString('base64url'),
            authenticatorData: authenticatorData.toString('base64url'),
            signature: signature.toString('base64url'),
        };
    };

    const badHandleVerify = await gPost('/__gate/auth/verify', {
        ...signAssertion(modalOpts.json.challenge),
        userHandle: gate.state.accounts[0].id, // admin's id, NOT alice's!
    }, { 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(badHandleVerify.status, 403, 'Assertion with mismatched userHandle must be rejected');

    const modalOpts2 = await gPost('/__gate/auth/options', {}, { 'tailscale-user-login': 'alice@tailnet.test' });
    const goodHandleVerify = await gPost('/__gate/auth/verify', {
        ...signAssertion(modalOpts2.json.challenge),
        userHandle: aliceAcct.id,
    }, { 'tailscale-user-login': 'alice@tailnet.test' });
    assert.equal(goodHandleVerify.status, 200);
    assert.equal(goodHandleVerify.json.handle, 'alice');

    // 10. Painter per-user cap (2 concurrent max) & random 24-hex job IDs
    const slowPainter = createPainter({
        provider: 'sd-webui',
        endpoint: `http://127.0.0.1:9`,
        unloadLlm: false,
        engine: {
            busy: false,
            backend: 'koboldcpp',
            enqueueExclusive: () => {},
            cancelQueued: () => false,
        },
        log: () => {},
    });
    const pj1 = slowPainter.start({ user: 'alice', role: 'admin', avatar: 'A.png', chat: 'C', items: [{ id: '1', prompt: 'p' }], save: () => '/x' });
    const pj2 = slowPainter.start({ user: 'alice', role: 'admin', avatar: 'A.png', chat: 'C', items: [{ id: '2', prompt: 'p' }], save: () => '/y' });
    assert.match(pj1, /^paint-[0-9a-f]{24}$/, 'Painter job ID must use paint- + 12 random bytes (24 hex chars)');
    assert.match(pj2, /^paint-[0-9a-f]{24}$/, 'Second painter job ID must also use paint- + 24 hex chars');
    assert.notEqual(pj2, pj1);
    assert.throws(
        () => slowPainter.start({ user: 'alice', role: 'admin', avatar: 'A.png', chat: 'C', items: [{ id: '3', prompt: 'p' }], save: () => '/z' }),
        (err) => err?.status === 429,
        '3rd concurrent paint job for the same admin must reject with 429',
    );
    slowPainter.cancelAllForUser('alice');

    // 11. Live Host CLI (`depart gate user ...`) talking to running Depart via loopback `/api/_admin/gate/*`
    const cfgPath = path.join(tmp, 'config.live.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        port: appPort,
        dataRoot: tmp,
        gate: { enabled: true, port: gatePort, hosts: ['depart-multi.example.ts.net'], passwordMinLength: 8 },
    }, null, 2));
    const pidFile = pidFilePath(tmp);
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port: appPort, shutdownToken }), { mode: 0o600 });
    const pwFile = path.join(tmp, 'bob.pw');
    fs.writeFileSync(pwFile, 'harbor-voyager-pass-1\n', { mode: 0o600 });

    const runCli = async (...cliArgs) => {
        const { stdout } = await execFileAsync(process.execPath, [BIN_PATH, ...cliArgs, '--config', cfgPath, '--json'], { encoding: 'utf8' });
        return JSON.parse(stdout);
    };

    const cliAdd = await runCli('gate', 'user', 'add', 'bob', '--password-file', pwFile);
    assert.equal(cliAdd.account.username, 'bob');
    assert.equal(cliAdd.account.handle, 'bob');
    assert.equal(cliAdd.account.role, 'member');
    assert.ok(cliAdd.code);

    const cliList = await runCli('gate', 'user', 'list');
    assert.ok(cliList.accounts.some(a => a.username === 'bob'));

    // Rename bob -> bobby (handle remains bob!)
    const cliRename = await runCli('gate', 'user', 'rename', 'bob', 'bobby');
    assert.equal(cliRename.account.username, 'bobby');
    assert.equal(cliRename.account.handle, 'bob');

    // Create data in bob's folder, then remove with --force --delete-data -> folder deleted & handle retired
    fs.mkdirSync(path.join(tmp, 'bob', 'chats'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'bob', 'settings.json'), '{}');
    const cliRemove = await runCli('gate', 'user', 'remove', 'bobby', '--force', '--delete-data');
    assert.equal(cliRemove.ok, true);
    assert.equal(cliRemove.dataDeleted, true);
    assert.equal(fs.existsSync(path.join(tmp, 'bob')), false, '--delete-data must delete removed user folder');

    // Re-adding "bob" must allocate "bob-2" because "bob" is in retiredHandles!
    const cliReadd = await runCli('gate', 'user', 'add', 'bob');
    assert.equal(cliReadd.account.handle, 'bob-2', 'Retired handle must never be reused');
    assert.equal(cliReadd.kind, 'invite', 'Unconfigured account must receive a 24h invite link');

    // Revoking bob's pairing code leaves alice's intact
    createPairingCode({ statePath: path.join(tmp, '_depart-gate', 'state.json'), accountId: aliceAcct.id, kind: 'repair' });
    const cliRevokeBob = await runCli('gate', 'revoke', 'bob');
    assert.equal(cliRevokeBob.revokedCode, true);
    const cliStatus = await runCli('gate', 'status');
    assert.equal(cliStatus.via, 'live');
    assert.equal(Boolean(cliStatus.activePairings?.alice), true, 'Revoking bob must leave alice pairing code intact');
    assert.equal(Boolean(cliStatus.activePairings?.bob), false);
    assert.equal(verifyAndConsumePairingCode({ statePath: path.join(tmp, '_depart-gate', 'state.json'), code: cliReadd.code }).ok, false);
});

test('Security audit regressions (Gate Auth, Crypto, Pairing, Proxy, Boundary & CLI)', async (t) => {
    const { isValidPasswordInput } = await import('../server/gate/password.mjs');
    const { parseAuthData } = await import('../server/gate/webauthn.mjs');
    const { formatHostForUrl } = await import('../shared/lib/loopback.js');

    // L2: parsePasswordHash enforces true 128*r*(N+p+2) memory bound & invalid params never leak semaphore
    assert.equal(
        parsePasswordHash(`scrypt$v=1$n=65536$r=8$p=1$${'a'.repeat(22)}$${'b'.repeat(86)}`),
        null,
        'N=65536 r=8 p=1 exceeds 64 MiB maxmem because of 128*r*(N+p+2) overhead',
    );
    assert.equal(isValidPasswordInput(''), false);
    assert.equal(isValidPasswordInput('a'.repeat(257)), false);
    assert.equal(isValidPasswordInput('abc\0def'), false);
    assert.equal(isValidPasswordInput('valid-pw-1234'), true);
    const validHash = await hashPassword('valid-pw-1234', { minLength: 8 });
    assert.equal((await verifyPassword('', validHash)).ok, false, 'LM3: empty password fails cleanly');
    assert.equal((await verifyPassword('a'.repeat(257), validHash)).ok, false, 'LM3: overlong password fails cleanly');
    assert.equal((await verifyPassword('valid\0pw', validHash)).ok, false, 'LM3: NUL password fails cleanly');
    assert.equal((await verifyPassword('valid-pw-1234', validHash)).ok, true, 'L2: semaphore still healthy after invalid inputs');

    // M4: WebAuthn credentialId capped at [1, 1023] bytes per W3C WebAuthn §6.5.1
    const mkAuthData = (idLen) => {
        const rpIdHash = crypto.createHash('sha256').update('depart.sec.ts.net').digest();
        const aaguid = Buffer.alloc(16, 0);
        const lenBuf = Buffer.alloc(2);
        lenBuf.writeUInt16BE(idLen, 0);
        return Buffer.concat([rpIdHash, Buffer.from([0x45]), Buffer.alloc(4), aaguid, lenBuf, Buffer.alloc(idLen, 0xaa), Buffer.from([0xa0])]);
    };
    assert.throws(() => parseAuthData(mkAuthData(1024)), /Bad authenticator data/, 'M4: credentialId > 1023 bytes must be rejected');
    assert.throws(() => parseAuthData(mkAuthData(0)), /Bad authenticator data/, 'M4: empty credentialId must be rejected');
    assert.equal(parseAuthData(mkAuthData(64)).credentialId.length, 64, 'M4: normal 64-byte credentialId parses cleanly');

    // M8: IPv6 URL formatting
    assert.equal(formatHostForUrl('::1'), '[::1]');
    assert.equal(formatHostForUrl('[::1]'), '[::1]');
    assert.equal(formatHostForUrl('127.0.0.1'), '127.0.0.1');

    // Spin up live Depart + in-process Gate on BOTH a .ts.net host AND a custom non-.ts.net host
    const shutdownToken = crypto.randomBytes(16).toString('hex');
    const proxySecret = crypto.randomBytes(24).toString('base64url');
    let fakeNow = Date.now();
    const { srv, port: appPort, tmp } = await startTestServer(t, {
        prefix: 'dep-sec-audit-',
        makeOptions: (dir) => ({
            disableRelay: true,
            shutdownToken,
            gateProxySecret: proxySecret,
            gate: {
                enabled: true,
                separateProcess: false,
                tailscaleServe: true,
                port: 0,
                hosts: ['audit.example.ts.net', 'custom.example.com'],
                passwordMinLength: 8,
                statePath: path.join(dir, '_depart-gate', 'state.json'),
                now: () => fakeNow,
                log: () => {},
            },
        }),
    });
    const gate = srv.getGate();
    const gatePort = gate.server.address().port;

    const gReq = (method, p, body = null, headers = {}, host = 'audit.example.ts.net') => rawHttp(gatePort, method, p, {
        host,
        ...(method !== 'GET' && method !== 'HEAD' ? { origin: `https://${host}` } : {}),
        ...headers,
    }, body);

    const admPw = await gate.adminHandle('user-password', { username: 'admin', password: 'harbor-audit-pass-1' });
    assert.equal(admPw.ok, true);
    const aliceAdd = await gate.adminHandle('user-add', { username: 'alice', password: 'beacon-audit-pass-1', tailscaleLogin: 'Alice@Example.NET' });
    assert.equal(aliceAdd.ok, true);
    const bobAdd = await gate.adminHandle('user-add', { username: 'bob' }); // unconfigured invite
    assert.equal(bobAdd.ok, true);

    const signIn = async (username, password, extraHeaders = {}, host = 'audit.example.ts.net') => {
        const res = await gReq('POST', '/__gate/password/verify', { username, password }, extraHeaders, host);
        assert.equal(res.status, 200, `Expected ${username} sign-in 200, got ${res.status}: ${res.text}`);
        const raw = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie'];
        return String(raw || '').split(';')[0];
    };

    // LM2: Tailscale login normalized to lowercase on creation & sign-in, AND ignored on non-.ts.net custom host!
    const aliceCookieTs = await signIn('alice', 'beacon-audit-pass-1', { 'tailscale-user-login': 'ALICE@example.net' }, 'audit.example.ts.net');
    const aliceWrongTs = await gReq('POST', '/__gate/password/verify', { username: 'alice', password: 'beacon-audit-pass-1' }, { 'tailscale-user-login': 'mallory@example.net' }, 'audit.example.ts.net');
    assert.equal(aliceWrongTs.status, 403, 'LM2: mismatched Tailscale login on .ts.net must be rejected');
    // On custom.example.com (non-.ts.net), spoofed Tailscale-User-Login must be IGNORED (not trusted to pin/match or bypass)!
    const spoofedCustom = await gReq('GET', '/__gate/status', null, { cookie: aliceCookieTs, 'tailscale-user-login': 'mallory@example.net' }, 'custom.example.com');
    assert.equal(spoofedCustom.status, 200, 'LM2: spoofed Tailscale-User-Login on non-.ts.net host must be ignored, not treated as trusted Tailscale header');

    const adminCookie = await signIn('admin', 'harbor-audit-pass-1');

    // M1 & L5: GET /__gate/pair NEVER 302-redirects to /__gate/setup even with a fresh session, omits hasActiveCode, and includes form-action 'self'
    const pairPage = await gReq('GET', '/__gate/pair', null, { cookie: adminCookie });
    assert.equal(pairPage.status, 200, 'M1: GET /__gate/pair must never 302-redirect into another user setup');
    assert.equal(pairPage.text.includes('hasActiveCode'), false, 'L5: /__gate/pair must not expose hasActiveCode');
    assert.match(String(pairPage.headers['content-security-policy'] || ''), /form-action 'self'/, 'L10: Gate CSP must include form-action self');

    // LM3: Malformed password shapes rejected with 400 BEFORE account lookup
    for (const badPw of ['', 'x'.repeat(257), 'bad\0pw']) {
        const badShape = await gReq('POST', '/__gate/password/verify', { username: 'nobody_here', password: badPw });
        assert.equal(badShape.status, 400, `LM3: malformed password shape must return 400 before lookup (got ${badShape.status})`);
    }

    // M2: /__gate/password/set validates newPassword BEFORE verifying currentPassword (zero brute-force oracle!)
    // AND throttles + revokes session after 5 bad currentPassword attempts
    const oracleProbe = await gReq('POST', '/__gate/password/set', {
        currentPassword: 'completely-wrong-password',
        newPassword: '123', // invalid (< minLength 8)
    }, { cookie: aliceCookieTs, 'tailscale-user-login': 'alice@example.net', 'x-depart-account': 'alice' });
    assert.equal(oracleProbe.status, 400, 'M2: invalid newPassword must return 400 BEFORE verifying currentPassword');

    const freshAlice = await signIn('alice', 'beacon-audit-pass-1', { 'tailscale-user-login': 'alice@example.net' });
    let lastSetRes;
    for (let i = 0; i < 5; i++) {
        lastSetRes = await gReq('POST', '/__gate/password/set', {
            currentPassword: `wrong-cur-${i}`,
            newPassword: 'new-valid-password-99',
        }, { cookie: freshAlice, 'tailscale-user-login': 'alice@example.net', 'x-depart-account': 'alice' });
    }
    assert.equal(lastSetRes.status, 403);
    assert.match(String(lastSetRes.headers['set-cookie'] || ''), /Max-Age=0/, 'M2: 5th bad currentPassword must revoke session');
    const afterRevoke = await gReq('GET', '/api/ping', null, { cookie: freshAlice, 'tailscale-user-login': 'alice@example.net' });
    assert.equal(afterRevoke.status, 401, 'M2: revoked session from /password/set must be dead');

    // M3: Per-actor rate limiting & NO global pair-code burn!
    // Actor A fires 6 wrong /pair/verify guesses -> Actor A gets 429, yet Bob's pending invite code STILL WORKS!
    for (let i = 0; i < 6; i++) {
        await gReq('POST', '/__gate/pair/verify', { code: `WRONG-CODE-${i}` }, { 'tailscale-user-login': 'noisy@example.net' });
    }
    const noisyPair = await gReq('POST', '/__gate/pair/verify', { code: 'WRONG-CODE-7' }, { 'tailscale-user-login': 'noisy@example.net' });
    assert.equal(noisyPair.status, 429, 'M3: noisy actor must be per-actor rate-limited on /pair/verify');

    // Actor A fires 12 malformed {} posts to /auth/verify -> Actor A gets 429, while Actor B still gets clean 403/200!
    for (let i = 0; i < 12; i++) {
        await gReq('POST', '/__gate/auth/verify', {}, { 'tailscale-user-login': 'noisy-auth@example.net' });
    }
    const noisyAuth = await gReq('POST', '/__gate/auth/verify', {}, { 'tailscale-user-login': 'noisy-auth@example.net' });
    assert.equal(noisyAuth.status, 429, 'M3: noisy actor must be rate-limited on /auth/verify');
    const cleanActorAuth = await gReq('POST', '/__gate/auth/verify', {}, { 'tailscale-user-login': 'clean@example.net' });
    assert.equal(cleanActorAuth.status, 403, 'M3: clean actor must NOT be locked out by noisy actor malformed auth posts');

    // Conditional auth/options must NOT consume actor rate-limit quota (seed 1 passkey so /auth/options returns 200)
    const adminAcctForCond = gate.state.accounts.find(a => a.username === 'admin');
    adminAcctForCond.credentials.push({ id: 'cond-test-cred', rpId: 'audit.example.ts.net', label: 'Cond', publicKey: {}, alg: -7, counter: 0, createdAt: Date.now() });
    for (let i = 0; i < 35; i++) {
        const cond = await gReq('POST', '/__gate/auth/options', { conditional: true }, { 'tailscale-user-login': 'cond@example.net' });
        assert.equal(cond.status, 200, 'M3: conditional /auth/options must not self-throttle');
    }
    adminAcctForCond.credentials.length = 0;

    // L3: Tailscale login mismatch does NOT consume a pairing code; invite refused if already configured; CLI user-password revokes pending code
    const aliceRepair = createPairingCode({ statePath: path.join(tmp, '_depart-gate', 'state.json'), accountId: aliceAdd.account.id, kind: 'repair' });
    const badTsPair = await gReq('POST', '/__gate/pair/verify', { code: aliceRepair.code }, { 'tailscale-user-login': 'mallory@example.net' });
    assert.equal(badTsPair.status, 403, 'L3: wrong Tailscale user must not redeem Alice code');
    // Alice can STILL redeem her unconsumed code!
    const goodTsPair = await gReq('POST', '/__gate/pair/verify', { code: aliceRepair.code }, { 'tailscale-user-login': 'alice@example.net' });
    assert.equal(goodTsPair.status, 200, 'L3: failed Tailscale pin check must not consume pairing code');

    // Invite code for already-configured account must be rejected (and NOT consumed!)
    const staleInvite = createPairingCode({ statePath: path.join(tmp, '_depart-gate', 'state.json'), accountId: aliceAdd.account.id, kind: 'invite' });
    const staleInviteRes = await gReq('POST', '/__gate/pair/verify', { code: staleInvite.code }, { 'tailscale-user-login': 'alice@example.net' });
    assert.equal(staleInviteRes.status, 403, 'L3: invite code must be refused when account is already configured');

    // Bob's original invite code survived noisy actor's guesses, and CLI user-password revokes it!
    const bobPwRes = await gate.adminHandle('user-password', { username: 'bob', password: 'lantern-audit-pass-123' });
    assert.equal(bobPwRes.ok, true);
    const bobRevoked = await gReq('POST', '/__gate/pair/verify', { code: bobAdd.code });
    assert.equal(bobRevoked.status, 403, 'L3: admin user-password must revoke pending pairing codes for target account');

    // LM1: Gate URL # fragment parser differential rejected with 403
    const fragShutdown = await gReq('POST', '/api/shutdown#x', {}, { cookie: adminCookie });
    assert.equal(fragShutdown.status, 403, 'LM1: # fragment in path must be rejected with 403');
    const fragTraversal = await gReq('GET', '/user/images/..#x', null, { cookie: adminCookie });
    assert.equal(fragTraversal.status, 403, 'LM1: # fragment with dot-segment must be rejected with 403');

    // LM4: Authenticated Gate POSTs reject mismatched X-Depart-Account with 409 account-changed
    const mismatchGatePost = await gReq('POST', '/__gate/settings', { idleMinutes: 15 }, { cookie: adminCookie, 'x-depart-account': 'alice' });
    assert.equal(mismatchGatePost.status, 409, 'LM4: Gate POST with wrong X-Depart-Account must return 409');
    assert.equal(mismatchGatePost.json?.code, 'account-changed');

    // M4: 16-credential cap per account & /register/options rate limiting
    const adminAcct = gate.state.accounts.find(a => a.username === 'admin');
    for (let i = 0; i < 16; i++) {
        adminAcct.credentials.push({ id: `fake-cred-${i}`, rpId: 'audit.example.ts.net', label: `Key ${i}`, publicKey: {}, alg: -7, counter: 0, createdAt: Date.now() });
    }
    const overCapReg = await gReq('POST', '/__gate/register/options', {}, { cookie: adminCookie, 'x-depart-account': 'default-user' });
    assert.equal(overCapReg.status, 400, 'M4: >16 credentials on account must be rejected');

    // L4: Removing a passkey revokes sessions minted with that credId while preserving other sessions
    const fakeCredId = 'fake-cred-0';
    const passkeyTok = crypto.randomBytes(32).toString('base64url');
    const passkeyHash = crypto.createHash('sha256').update(passkeyTok).digest('hex');
    gate.store.sessions.push({
        hash: passkeyHash,
        accountId: adminAcct.id,
        credId: fakeCredId,
        created: fakeNow,
        lastActive: fakeNow,
        passkeyAt: fakeNow,
        passwordAt: 0,
        pairAt: 0,
    });
    const passkeyCookie = `__Host-depart_gate=${passkeyTok}`;
    assert.equal((await gReq('GET', '/api/ping', null, { cookie: passkeyCookie })).status, 200);
    const rmRes = await gReq('POST', '/__gate/remove', { id: fakeCredId }, { cookie: adminCookie, 'x-depart-account': 'default-user' });
    assert.equal(rmRes.status, 200);
    assert.equal((await gReq('GET', '/api/ping', null, { cookie: passkeyCookie })).status, 401, 'L4: passkey session must be revoked when that passkey is removed');
    assert.equal((await gReq('GET', '/api/ping', null, { cookie: adminCookie })).status, 200, 'L4: unrelated password session must remain active');
    adminAcct.credentials.length = 0;

    // H1, L8, LM5: Case-insensitive X-Depart-Account on /API/* & /user/images/*, required on gateSigned browser mutating /api/*,
    // HTTPS Origin enforcement on gateSigned mutating requests, and pre-JSON-parse 403 on member /api/setup/*
    const bobCookie = await signIn('bob', 'lantern-audit-pass-123');
    const upperCaseMismatch = await gReq('POST', '/API/settings/get', {}, { cookie: bobCookie, 'x-depart-account': 'alice' });
    assert.equal(upperCaseMismatch.status, 409, 'H1: /API/* case variation must enforce X-Depart-Account');
    const imgMismatch = await gReq('GET', '/user/images/Narrator/none.png', null, { cookie: bobCookie, 'x-depart-account': 'alice' });
    assert.equal(imgMismatch.status, 409, 'H1: /user/images/* must enforce X-Depart-Account');
    const charMismatch = await gReq('GET', '/characters/Narrator.png', null, { cookie: bobCookie, 'x-depart-account': 'alice' });
    assert.equal(charMismatch.status, 409, 'H1: /characters/* must enforce X-Depart-Account');
    const missingBrowserClaim = await gReq('POST', '/api/settings/save', {}, {
        cookie: bobCookie,
        'sec-fetch-site': 'same-origin',
    });
    assert.equal(missingBrowserClaim.status, 409, 'H1: gateSigned browser fetch mutating /api/* without X-Depart-Account must return 409');

    // L8: gateSigned mutating request directly to Depart with http:// Origin must be rejected 403
    const signedHdrs = buildSignedGateHeaders({
        secret: proxySecret,
        method: 'POST',
        originalUrl: '/api/settings/get',
        accountId: bobAdd.account.id,
        handle: 'bob',
        role: 'member',
        username: 'bob',
    });
    const httpOriginRes = await rawHttp(appPort, 'POST', '/api/settings/get', {
        host: 'audit.example.ts.net',
        origin: 'http://audit.example.ts.net',
        'x-depart-account': 'bob',
        ...signedHdrs,
    }, {});
    assert.equal(httpOriginRes.status, 403, 'L8: req.gateSigned mutating request with http:// Origin must return 403');

    // LM5: Non-admin member hitting /api/setup/apply with >64kb garbage body must get 403 BEFORE JSON parse (NOT 413/400)
    const hugeMemberSetup = await gReq('POST', '/api/setup/apply', 'x'.repeat(100_000), {
        cookie: bobCookie,
        'x-depart-account': 'bob',
        'content-type': 'application/json',
    });
    assert.equal(hugeMemberSetup.status, 403, 'LM5: non-admin /api/setup/* must reject with 403 BEFORE parsing JSON body');

    // H2, M8, L9: CLI gate reset --force refuses on live PID (even on mismatched port!), strict flag check, & symlink --password-file rejection
    const cfgPath = path.join(tmp, 'config.sec.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        port: appPort + 111, // DIFFERENT port from live pidInfo.port!
        dataRoot: tmp,
        gate: { enabled: true, port: gatePort, hosts: ['audit.example.ts.net'], statePath: path.join(tmp, '_depart-gate', 'state.json') },
    }, null, 2));
    fs.writeFileSync(pidFilePath(tmp), JSON.stringify({ pid: process.pid, port: appPort, shutdownToken }), { mode: 0o600 });

    await assert.rejects(
        () => execFileAsync(process.execPath, [BIN_PATH, 'gate', 'reset', '--force', '--config', cfgPath], { encoding: 'utf8' }),
        /running|Stop Depart/i,
        'H2: depart gate reset --force must refuse when live PID exists even on a different port',
    );
    assert.equal(fs.existsSync(path.join(tmp, '_depart-gate', 'state.json')), true, 'H2: state.json must remain intact after refused reset');

    // L9: CLI strict: true rejects unknown flags
    await assert.rejects(
        () => execFileAsync(process.execPath, [BIN_PATH, 'gate', 'status', '--bogus-unknown-flag', '--config', cfgPath], { encoding: 'utf8' }),
        /Unknown option|bogus-unknown-flag/i,
        'L9: CLI must reject unknown flags under strict: true',
    );

    // L9: CLI --password-file rejects symlinks
    const realPw = path.join(tmp, 'real.pw');
    const linkPw = path.join(tmp, 'link.pw');
    fs.writeFileSync(realPw, 'secret-password-999\n', { mode: 0o600 });
    fs.symlinkSync(realPw, linkPw);
    await assert.rejects(
        () => execFileAsync(process.execPath, [BIN_PATH, 'gate', 'user', 'add', 'charlie', '--password-file', linkPw, '--config', cfgPath], { encoding: 'utf8' }),
        /non-regular|symlinked/i,
        'L9: --password-file must reject symlinks',
    );
});

test('Security audit regressions (Multi-Tenant Relay, Painter, Memory, SSE & Voice)', async (t) => {
    const { createMemoryStore } = await import('../server/relay/memory.mjs');
    const { createEventBus } = await import('../server/routes/events-routes.mjs');
    const { createVoiceAhead } = await import('../server/relay/voice/cache.mjs');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');

    // M5: openai-compat completion body allowlist, max_tokens clamp, genkey strip, & member model-swap RBAC block
    const seenBodies = [];
    const mockCompat = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ data: [{ id: 'host-approved-model' }] }));
            }
            if (req.url === '/v1/completions') {
                let parsed = {};
                try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
                seenBodies.push(parsed);
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('data: {"choices":[{"text":"Safe reply","finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
                return res.end();
            }
            res.writeHead(404); res.end();
        });
    });
    await new Promise(r => mockCompat.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockCompat.close(() => r())));

    const { srv } = await startTestServer(t, {
        prefix: 'dep-sec-relay-',
        makeOptions: (dir) => ({
            kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: mockCompat.address().port, model: 'host-approved-model', protectTries: false },
            gate: {
                enabled: true,
                separateProcess: false,
                port: 0,
                hosts: ['relay-audit.example.ts.net'],
                passwordMinLength: 8,
                statePath: path.join(dir, '_depart-gate', 'state.json'),
                log: () => {},
            },
        }),
    });
    const gate = srv.getGate();
    const gatePort = gate.server.address().port;
    assert.equal((await gate.adminHandle('user-add', { username: 'member1', password: 'relay-beacon-pass-1' })).ok, true);

    const gReq = (method, p, body = null, headers = {}) => rawHttp(gatePort, method, p, {
        host: 'relay-audit.example.ts.net',
        ...(method !== 'GET' && method !== 'HEAD' ? { origin: 'https://relay-audit.example.ts.net' } : {}),
        ...headers,
    }, body);

    const memberLogin = await gReq('POST', '/__gate/password/verify', { username: 'member1', password: 'relay-beacon-pass-1' });
    assert.equal(memberLogin.status, 200);
    const memberCookie = String((Array.isArray(memberLogin.headers['set-cookie']) ? memberLogin.headers['set-cookie'][0] : memberLogin.headers['set-cookie']) || '').split(';')[0];

    const startRes = await gReq('POST', '/api/relay/start?id=m5AuditTurn1&avatar=Narrator.png&chat=Story1', {
        api_type: 'openai-compat',
        stream: true,
        prompt: 'Hello world',
        model: 'evil-unauthorized-model-70b',
        max_tokens: 999999,
        max_length: 999999,
        genkey: 'ATTACKER_GENKEY',
        injected_unknown_key: 'should-be-stripped',
    }, { cookie: memberCookie, 'x-depart-account': 'member1' });
    assert.equal(startRes.status, 200);
    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0].model, 'host-approved-model', 'M5: openai-compat model MUST be forcibly overwritten with host model');
    assert.ok(seenBodies[0].max_tokens <= 4096, `M5: max_tokens must be clamped (got ${seenBodies[0].max_tokens})`);
    assert.ok(seenBodies[0].max_length === undefined || seenBodies[0].max_length <= 4096, `M5: max_length must be clamped (got ${seenBodies[0].max_length})`);
    assert.equal(seenBodies[0].genkey, undefined, 'M5: client genkey must be stripped');
    assert.equal(seenBodies[0].injected_unknown_key, undefined, 'M5: non-allowlisted body keys must be stripped');

    // M6: Gate per-session SSE stream cap (6 allowed, 7th returns 429)
    const openGateStream = () => new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port: gatePort,
            method: 'GET',
            path: '/api/events',
            headers: { host: 'relay-audit.example.ts.net', cookie: memberCookie, accept: 'text/event-stream' },
        }, (res) => {
            res.on('data', () => {});
            resolve({ status: res.statusCode, close: () => req.destroy() });
        });
        req.on('error', reject);
        req.end();
    });
    const opened = [];
    try {
        for (let i = 0; i < 6; i++) {
            const s = await openGateStream();
            opened.push(s);
            assert.equal(s.status, 200, `Stream ${i + 1}/6 should open`);
        }
        const s7 = await openGateStream();
        opened.push(s7);
        assert.equal(s7.status, 429, 'M6: 7th concurrent Gate SSE stream for same session must return 429');
    } finally {
        for (const s of opened) s.close();
    }

    // L6: Event bus reserves admin headroom so members cannot fill all global slots and 429 admin
    const bus = createEventBus({ maxStreams: 4, maxPerUser: 4, adminReserve: 2, keepaliveMs: 60_000 });
    t.after(() => bus.close());
    const mkFakeReqRes = (handle, role) => {
        const handlers = new Map();
        const req = {
            user: { profile: { handle, role } },
            socket: { setKeepAlive() {} },
            once: (ev, fn) => handlers.set(ev, fn),
        };
        let statusCode = 200;
        const res = {
            writableEnded: false,
            destroyed: false,
            status(c) { statusCode = c; return this; },
            set() { return this; },
            json() { return this; },
            write() {},
            end() { this.writableEnded = true; },
            destroy() { this.destroyed = true; },
            flushHeaders() {},
            once() {},
            getStatus: () => statusCode,
        };
        return { req, res };
    };
    let registeredHandler = null;
    bus.register({ get: (_p, fn) => { registeredHandler = fn; } });
    const m1 = mkFakeReqRes('m1', 'member');
    const m2 = mkFakeReqRes('m2', 'member');
    const m3 = mkFakeReqRes('m3', 'member');
    const adm = mkFakeReqRes('default-user', 'admin');
    registeredHandler(m1.req, m1.res);
    registeredHandler(m2.req, m2.res);
    registeredHandler(m3.req, m3.res);
    registeredHandler(adm.req, adm.res);
    assert.equal(m1.res.getStatus(), 200);
    assert.equal(m2.res.getStatus(), 200);
    assert.equal(m3.res.getStatus(), 429, 'L6: member must hit memberGlobalCap (globalCap - adminReserve)');
    assert.equal(adm.res.getStatus(), 200, 'L6: admin must still be admitted into reserved headroom');

    // M7: Painter counts cancelled-but-running jobs toward cap, tightens member caps (maxItems: 4, maxActivePerUser: 1), & yields between items on foreground waiter
    let fgWaiting = false;
    let paintCalls = 0;
    let holdNextSd = false;
    let releaseHeldSd = null;
    let heldSdArrived = null;
    const mockSd = http.createServer((req, res) => {
        req.resume();
        paintCalls++;
        if (paintCalls === 1) fgWaiting = true; // trigger foreground waiter right after item 1!
        const reply = () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ images: [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')] }));
        };
        if (holdNextSd) {
            holdNextSd = false;
            releaseHeldSd = reply;
            heldSdArrived?.();
            return;
        }
        reply();
    });
    await new Promise(r => mockSd.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { mockSd.closeAllConnections?.(); mockSd.close(() => r()); }));
    let exclusiveCalls = 0;
    const yieldPainter = createPainter({
        provider: 'sd-webui',
        endpoint: `http://127.0.0.1:${mockSd.address().port}`,
        unloadLlm: true,
        engine: {
            busy: false,
            backend: 'koboldcpp',
            hasForegroundWaiters: () => fgWaiting,
            unloadModel: async () => true,
            restoreModel: async () => true,
            enqueueExclusive: (task) => {
                exclusiveCalls++;
                // On re-enqueue after yield, clear fgWaiting so remaining item completes
                if (exclusiveCalls > 1) fgWaiting = false;
                setImmediate(async () => {
                    try { await task.work(); } catch (err) { task.onError?.(err); }
                    task.onFinished?.();
                });
                return task;
            },
            cancelQueued: () => false,
        },
        log: () => {},
    });
    // Member maxItems: 4 (>4 rejected)
    assert.throws(
        () => yieldPainter.start({
            user: 'member1', role: 'member', avatar: 'A.png', chat: 'C',
            items: [1, 2, 3, 4, 5].map(n => ({ id: String(n), prompt: 'p' })),
            save: () => '/x',
        }),
        /At most 4 pictures at a time/,
        'M7: member batch > 4 items must be rejected',
    );
    // Start a 2-item batch -> after item 1, hasForegroundWaiters() triggers between-item yield & re-enqueue!
    const yieldJobId = yieldPainter.start({
        user: 'member1', role: 'member', avatar: 'A.png', chat: 'C',
        items: [{ id: 'a', prompt: 'p1' }, { id: 'b', prompt: 'p2' }],
        save: (name) => `/user/images/${name}`,
    });
    // Member maxActivePerUser: 1 -> 2nd concurrent job returns 429
    assert.throws(
        () => yieldPainter.start({
            user: 'member1', role: 'member', avatar: 'A.png', chat: 'C',
            items: [{ id: 'c', prompt: 'p3' }],
            save: () => '/y',
        }),
        (err) => err?.status === 429,
        'M7: member must be capped at 1 active paint job',
    );
    for (let i = 0; i < 40 && yieldPainter.status(yieldJobId, 'member1')?.phase !== 'done'; i++) {
        await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(yieldPainter.status(yieldJobId, 'member1')?.phase, 'done');
    assert.ok(exclusiveCalls >= 2, `M7: painter must yield between items and re-enqueue when foreground turn is waiting (got ${exclusiveCalls} enqueue calls)`);

    // M7: Cancelled-but-still-running paint job MUST still count toward per-user cap until worker exits
    holdNextSd = true;
    const sdWait = new Promise(r => { heldSdArrived = r; });
    const cancelJobId = yieldPainter.start({
        user: 'member1', role: 'member', avatar: 'A.png', chat: 'C',
        items: [{ id: 'hold', prompt: 'held item' }],
        save: (name) => `/user/images/${name}`,
    });
    await sdWait;
    assert.equal(yieldPainter.cancel(cancelJobId, 'member1'), true);
    assert.throws(
        () => yieldPainter.start({
            user: 'member1', role: 'member', avatar: 'A.png', chat: 'C',
            items: [{ id: 'after-cancel', prompt: 'p4' }],
            save: () => '/z',
        }),
        (err) => err?.status === 429,
        'M7: cancelled-but-still-running paint job must still count toward per-user cap',
    );
    releaseHeldSd?.();
    for (let i = 0; i < 40 && !yieldPainter.status(cancelJobId, 'member1')?.endedAt; i++) {
        await new Promise(r => setTimeout(r, 15));
    }
    assert.ok(yieldPainter.status(cancelJobId, 'member1')?.endedAt, 'cancelled paint job must settle cleanly once HTTP finishes');

    // LM6: Try RAM globalTotalBytes enforcement with incremental byte tracking
    const mem = createMemoryStore({ totalBytes: 1024, globalTotalBytes: 1500, pictureBytes: 1024 });
    const sA = mem.create('alice', { avatar: 'A.png', file: 'TryA', isolated: true });
    const sB = mem.create('bob', { avatar: 'A.png', file: 'TryB', isolated: true });
    mem.putPicture('alice', sA, 'p1.jpg', Buffer.alloc(800, 1));
    assert.throws(
        () => mem.putPicture('bob', sB, 'p2.jpg', Buffer.alloc(800, 2)),
        /too many pictures|memory/i,
        'LM6: combined Try RAM across users must enforce globalTotalBytes cap',
    );
    mem.drop('alice', sA.file, sA.avatar);
    // After alice drops, bob can now store 800 bytes!
    mem.putPicture('bob', sB, 'p2.jpg', Buffer.alloc(800, 2));
    assert.equal(sB.pictures.get('p2.jpg')?.length, 800);

    // L7: Voice per-user caps on openai-tts (2/user) and mlx worker (2/user) + per-user createVoiceAhead slots
    const hangTts = http.createServer(() => { /* intentionally never responds until aborted */ });
    await new Promise(r => hangTts.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => hangTts.close(() => r())));
    const oaiTts = createSpeechWorker(() => false, { backend: 'openai-tts', endpoint: `http://127.0.0.1:${hangTts.address().port}` });
    const ac = new AbortController();
    const t1 = oaiTts.render({ text: 'one', _user: 'alice' }, ac.signal).catch(() => {});
    const t2 = oaiTts.render({ text: 'two', _user: 'alice' }, ac.signal).catch(() => {});
    await assert.rejects(
        () => oaiTts.render({ text: 'three', _user: 'alice' }, ac.signal),
        (err) => err?.code === 'voice_busy',
        'L7: openai-tts must cap each user at 2 concurrent slots',
    );
    // Bob is NOT blocked by Alice's 2 slots!
    const tBob = oaiTts.render({ text: 'bob', _user: 'bob' }, ac.signal).catch(() => {});
    ac.abort();
    await Promise.allSettled([t1, t2, tBob]);
    oaiTts.close();

    // L7: MLX worker caps each user at 2 queued/active items
    const mlxWorker = createSpeechWorker(() => true, { backend: 'mlx', available: () => true, script: '/nonexistent' });
    const acMlx = new AbortController();
    const mReq1 = mlxWorker.render({ text: 'one', _user: 'alice' }, acMlx.signal).catch(() => {});
    const mReq2 = mlxWorker.render({ text: 'two', _user: 'alice' }, acMlx.signal).catch(() => {});
    await assert.rejects(
        () => mlxWorker.render({ text: 'three', _user: 'alice' }, acMlx.signal),
        (err) => err?.code === 'voice_busy',
        'L7: MLX voice worker must cap each user at 2 queued/active items',
    );
    acMlx.abort();
    await Promise.allSettled([mReq1, mReq2]);
    mlxWorker.close();

    // L7: createVoiceAhead isolates staged items per user (Bob staging does NOT evict Alice!)
    const ahead = createVoiceAhead({
        idleForPreview: () => true,
        render: async () => Buffer.from('RIFF....WAVE'),
    });
    const ownerA = { user: 'alice', lifetime: new AbortController() };
    const ownerB = { user: 'bob', lifetime: new AbortController() };
    const turnA = { id: 'tA', abort: new AbortController() };
    const turnB = { id: 'tB', abort: new AbortController() };
    const jobA = { audio: Buffer.from('a'), text: 'hi a', seed: 1, transcript: '', performance: '' };
    const jobB = { audio: Buffer.from('b'), text: 'hi b', seed: 2, transcript: '', performance: '' };
    ahead.stage(ownerA, turnA, 'sA', jobA);
    ahead.stage(ownerB, turnB, 'sB', jobB);
    const takenA = await ahead.take(ownerA, 'tA', 'sA', jobA, new AbortController().signal);
    const takenB = await ahead.take(ownerB, 'tB', 'sB', jobB, new AbortController().signal);
    assert.ok(takenA?.audio, 'L7: Alice staged look-ahead must survive Bob staging');
    assert.ok(takenB?.audio, 'L7: Bob staged look-ahead must succeed independently');
    ahead.clear();
});

test('B4, B5, B6, B7, B8, B9, B10 & host-bridge regressions: offline first-run pair, lastLoginAt:null, Try image quota, 3-user RR, AbortSignal & paint yield, authEpoch + SESSION_MAX_AGE, tenantContext & separateProcess IPC', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { createGate } = await import('../server/gate/index.mjs');
    const { SESSION_MAX_AGE } = await import('../server/gate/store.mjs');
    const { createSessionManager } = await import('../server/gate/sessions.mjs');
    const { createGateRouteHandler } = await import('../server/gate/routes.mjs');
    const { createGateThrottle } = await import('../server/gate/throttle.mjs');
    const { createChallengeStore } = await import('../server/gate/webauthn.mjs');
    const { executeGateAdminAction } = await import('../server/gate/admin.mjs');
    const { createEngine } = await import('../server/relay/engine.mjs');
    const { createMemoryStore, MEMORY_PICTURE_PREFIX } = await import('../server/relay/memory.mjs');
    const { tenantContext } = await import('../server/relay/tenant.mjs');
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');
    const { silentRefWav } = await import('../server/relay/voice/presets.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-b4-b10-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. B4: First-run offline `depart gate pair` persists state.json so subsequent createGate redeems it cleanly
    const b4Dir = path.join(tmp, 'b4');
    fs.mkdirSync(b4Dir, { recursive: true });
    const b4StatePath = path.join(b4Dir, '_depart-gate', 'state.json');
    const b4CfgPath = path.join(b4Dir, 'config.local.json');
    fs.writeFileSync(b4CfgPath, JSON.stringify({
        dataRoot: b4Dir,
        gate: { enabled: true, port: 0, hosts: ['b4-first.example.ts.net'] },
    }, null, 2));
    assert.equal(fs.existsSync(b4StatePath), false, 'state.json must not exist prior to first-run offline pair');
    const pairCli = await execFileAsync(process.execPath, [BIN_PATH, 'gate', 'pair', '--json', '--config', b4CfgPath], { encoding: 'utf8' });
    const pairJson = JSON.parse(pairCli.stdout);
    assert.equal(fs.existsSync(b4StatePath), true, 'B4: offline first-run gate pair must persist state.json');

    const b4Gate = createGate({
        port: 0,
        upstreamPort: 9,
        hosts: () => ['b4-first.example.ts.net'],
        statePath: b4StatePath,
        proxySecret: 'b4-first-run-proxy-secret-0123456789',
        log: () => {},
    });
    const b4Port = await b4Gate.listen();
    t.after(() => b4Gate.close());
    const redeemRes = await rawHttp(b4Port, 'POST', '/__gate/pair/verify', {
        host: 'b4-first.example.ts.net',
        origin: 'https://b4-first.example.ts.net',
    }, { code: pairJson.code });
    assert.equal(redeemRes.status, 200, `B4: subsequent createGate must redeem first-run offline pair code (got ${redeemRes.status}: ${redeemRes.text})`);
    assert.equal(redeemRes.json?.ok, true);

    // 2. B5: normalizeAccount() preserves lastLoginAt: null across reload (never corrupts null -> 0)
    const b5StatePath = path.join(tmp, 'b5', 'state.json');
    const b5Store = createGateStore({ statePath: b5StatePath, lock: false, log: () => {} });
    await executeGateAdminAction({
        store: b5Store,
        statePath: b5StatePath,
        dataRoot: path.join(tmp, 'b5'),
        getPasswordMinLength: () => 12,
        getHosts: () => ['b5.example.ts.net'],
        log: () => {},
    }, 'user-add', { username: 'carol' });
    const b5Reloaded = createGateStore({ statePath: b5StatePath, lock: false, log: () => {} });
    const carol = b5Reloaded.state.accounts.find(a => a.username === 'carol');
    assert.strictEqual(carol?.lastLoginAt, null, 'B5: never-logged-in account must reload with lastLoginAt === null, never 0');
    assert.ok(typeof carol?.created === 'number' && carol.created > 0, 'B5: created timestamp must be valid');
    const parsedNull = parseStateFile('b5-inline.json', JSON.stringify({
        version: 2,
        accounts: [{ id: 'acc-1', username: 'admin', handle: 'default-user', role: 'admin', created: null, lastLoginAt: null }],
    }));
    assert.strictEqual(parsedNull.state.accounts[0].lastLoginAt, null, 'B5: parseStateFile must keep lastLoginAt: null');
    assert.ok(parsedNull.state.accounts[0].created > 0, 'B5: parseStateFile must replace created: null with valid timestamp');

    // 3. B6: /api/relay/memory/images/delete decrements memory.mjs userBytes/globalBytes so freed RAM budget is reusable
    const memB6 = createMemoryStore({ stories: 4, totalBytes: 1500, globalTotalBytes: 2048, pictureBytes: 1500 });
    const tryB6 = memB6.create('alice', { avatar: 'Guide.png', file: 'TryB6', isolated: true });
    const buf1 = Buffer.alloc(1000, 0x5a);
    memB6.putPicture('alice', tryB6, 'depart-b6-1.png', buf1);
    assert.equal(memB6.globalBytes, 1000);
    assert.equal(memB6.bytesFor('alice'), 1000);
    assert.throws(() => memB6.putPicture('alice', tryB6, 'depart-b6-over.png', Buffer.alloc(1000, 0x3b)), /too many pictures/i);
    assert.equal(memB6.deletePicture('alice', tryB6, 'depart-b6-1.png'), true);
    assert.equal(memB6.globalBytes, 0, 'B6: deletePicture must decrement globalBytes');
    assert.equal(memB6.bytesFor('alice'), 0, 'B6: deletePicture must decrement userBytes');
    assert.equal(buf1.every(b => b === 0), true, 'B6: deletePicture must zero freed buffer');
    memB6.putPicture('alice', tryB6, 'depart-b6-2.png', Buffer.alloc(1000, 0x7c));
    assert.equal(memB6.globalBytes, 1000, 'B6: freed Try picture RAM budget must be reusable');

    // Also verify HTTP POST /api/relay/memory/images/delete invokes deletePicture and decrements live server stats
    const b6Srv = await createDepartServer({
        port: 0,
        dataRoot: path.join(tmp, 'b6-srv'),
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: 9, model: 'noop', protectTries: false },
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
    });
    const b6Port = await b6Srv.listen();
    t.after(() => b6Srv.close());
    const liveMem = b6Srv.getRelay().memory;
    const liveTry = liveMem.create('default-user', { avatar: 'Guide.png', file: 'LiveB6Try', isolated: true });
    liveMem.putPicture('default-user', liveTry, 'depart-http-b6.png', Buffer.alloc(1200, 0x42));
    assert.equal(liveMem.globalBytes, 1200);
    assert.equal(liveMem.bytesFor('default-user'), 1200);
    const delImgRes = await rawHttp(b6Port, 'POST', '/api/relay/memory/images/delete', {
        host: `127.0.0.1:${b6Port}`,
        origin: `http://127.0.0.1:${b6Port}`,
    }, { tryId: liveTry.id, path: `${MEMORY_PICTURE_PREFIX}${liveTry.id}/depart-http-b6.png` });
    assert.equal(delImgRes.status, 200);
    assert.equal(liveMem.globalBytes, 0, 'B6: HTTP /api/relay/memory/images/delete must decrement memory.mjs globalBytes');
    assert.equal(liveMem.bytesFor('default-user'), 0, 'B6: HTTP /api/relay/memory/images/delete must decrement memory.mjs userBytes');

    // 4. B7 & B8 (Engine): AbortSignal removes waiter from hasForegroundWaiters(); paint yield runs waiting FG turn before next paint; 3-user RR serves A -> B -> C without starving C
    let loadedModel = 'koboldcpp/b7-b8-model';
    const pendingCompletes = [];
    const mockSchedKcpp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* empty */ }
            if (req.url === '/api/v1/model') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ result: loadedModel }));
            }
            if (req.url === '/api/extra/perf') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: 1 }));
            }
            if (req.url === '/api/admin/reload_config') {
                loadedModel = body.filename === 'unload_model' ? 'koboldcpp/Inactive' : 'koboldcpp/b7-b8-model';
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true }));
            }
            if (req.url === '/v1/completions') {
                const prompt = String(body.prompt || '');
                if (prompt.startsWith('HOLD:')) {
                    let release;
                    const gate = new Promise(r => { release = r; });
                    pendingCompletes.push({ prompt, release });
                    gate.then(() => {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ choices: [{ text: prompt }] }));
                    });
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ text: prompt }] }));
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise(r => mockSchedKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockSchedKcpp.close(() => r())));

    const schedEngine = createEngine({
        kcppPort: mockSchedKcpp.address().port,
        adminPassword: () => 'pw',
        memory: async () => 32,
        protectTries: false,
        log: () => {},
        timing: { unload: 2000, load: 2000, holdMax: 5000, settle: 5, poll: 20, scrubAfter: 50 },
    });
    await schedEngine.listen();
    t.after(() => schedEngine.close());

    // 4a. B7: AbortSignal removes waiting foreground turn from hasForegroundWaiters() immediately
    const blockerP = schedEngine.complete({ body: { prompt: 'HOLD:blocker', stream: false, max_tokens: 16 }, ctx: { user: 'u0', role: 'admin' } });
    for (let i = 0; i < 40 && pendingCompletes.length < 1; i++) await new Promise(r => setTimeout(r, 10));
    const acWait = new AbortController();
    const abortedWaitP = schedEngine.complete({
        body: { prompt: 'wait-then-abort', stream: false, max_tokens: 16 },
        ctx: { user: 'alice', role: 'member' },
        signal: acWait.signal,
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(schedEngine.hasForegroundWaiters(), true, 'Queued FG turn must appear in hasForegroundWaiters()');
    acWait.abort();
    const abortWaitRes = await abortedWaitP;
    assert.equal(abortWaitRes.status, 499);
    assert.equal(schedEngine.hasForegroundWaiters(), false, 'B7: AbortSignal must immediately remove waiting FG turn from hasForegroundWaiters()');
    pendingCompletes.shift().release();
    await (await blockerP).text();

    // 4b. B8 (Engine): 3-user round-robin serves A -> B -> C without starving C
    const rrHoldP = schedEngine.complete({ body: { prompt: 'HOLD:rr', stream: false, max_tokens: 16 }, ctx: { user: 'seed', role: 'admin' } });
    for (let i = 0; i < 40 && pendingCompletes.length < 1; i++) await new Promise(r => setTimeout(r, 10));
    const admittedOrder = [];
    const queueTurn = (u, tag) => schedEngine.complete({
        body: { prompt: `rr-${u}-${tag}`, stream: false, max_tokens: 16 },
        ctx: { user: u, role: 'member' },
        onAdmitted: () => admittedOrder.push(`${u}:${tag}`),
    }).then(r => r.text());
    const rrPs = [
        queueTurn('A', 1),
        queueTurn('B', 1),
        queueTurn('A', 2),
        queueTurn('B', 2),
        queueTurn('C', 1),
    ];
    await new Promise(r => setTimeout(r, 20));
    pendingCompletes.shift().release();
    await (await rrHoldP).text();
    await Promise.all(rrPs);
    assert.deepEqual(
        admittedOrder.slice(0, 3).map(s => s.split(':')[0]),
        ['A', 'B', 'C'],
        `B8: 3-user engine RR must serve A, B, C before repeating A/B (got ${admittedOrder.join(', ')})`,
    );

    // 4c. B7 (Paint yield): waiting FG turn runs AFTER paint-1 yields and BEFORE paint-2 re-enters EXCLUSIVE_HOLD
    const yieldTimeline = [];
    let releasePaint1;
    let paint1Started;
    const paint1Ready = new Promise(r => { paint1Started = r; });
    let paint2Done;
    const paint2Finished = new Promise(r => { paint2Done = r; });
    schedEngine.enqueueExclusive({
        user: 'alice',
        work: async () => {
            yieldTimeline.push('paint-1-start');
            paint1Started();
            await new Promise(r => { releasePaint1 = r; });
            yieldTimeline.push('paint-1-end');
        },
        onFinished: () => {},
        onError: () => {},
    });
    schedEngine.enqueueExclusive({
        user: 'alice',
        work: async () => {
            yieldTimeline.push('paint-2-start');
        },
        onFinished: () => { paint2Done(); },
        onError: () => { paint2Done(); },
    });
    await paint1Ready;
    const yieldFgP = schedEngine.complete({
        body: { prompt: 'fg-during-paint', stream: false, max_tokens: 16 },
        ctx: { user: 'bob', role: 'member' },
        onAdmitted: () => yieldTimeline.push('fg-admitted'),
    }).then(async (r) => { await r.text(); yieldTimeline.push('fg-done'); });
    await new Promise(r => setTimeout(r, 20));
    releasePaint1();
    await Promise.all([yieldFgP, paint2Finished]);
    assert.ok(
        yieldTimeline.indexOf('fg-done') > yieldTimeline.indexOf('paint-1-end')
        && yieldTimeline.indexOf('fg-done') < yieldTimeline.indexOf('paint-2-start'),
        `B7: paint yield must run waiting FG turn before re-entering EXCLUSIVE_HOLD (got ${yieldTimeline.join(' -> ')})`,
    );

    // 5. B8 (Voice worker): 3-user round-robin serves A -> B -> C without starving C
    const wavBytes = silentRefWav();
    const voiceServedUsers = [];
    const voiceReleases = [];
    const rrVoiceWorker = createSpeechWorker(() => false, {
        backend: 'mlx',
        available: () => true,
        launch: () => {
            const proc = new EventEmitter();
            proc.stdout = new PassThrough();
            proc.stdin = new PassThrough();
            proc.pid = 77002;
            proc.exitCode = null;
            proc.kill = () => { proc.exitCode = -9; };
            let buf = '';
            proc.stdin.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                let nl;
                while ((nl = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, nl).trim();
                    buf = buf.slice(nl + 1);
                    if (!line) continue;
                    const msg = JSON.parse(line);
                    voiceServedUsers.push(msg.text);
                    voiceReleases.push(() => proc.stdout.write(`${wavBytes.toString('base64')}\n`));
                }
            });
            setImmediate(() => proc.stdout.write('imported\n'));
            return proc;
        },
    });
    t.after(() => rrVoiceWorker.close());
    const vSeedP = rrVoiceWorker.render({ text: 'SEED', audio: wavBytes, _user: 'seed' });
    for (let i = 0; i < 40 && voiceReleases.length < 1; i++) await new Promise(r => setTimeout(r, 10));
    const vQueuePs = [
        rrVoiceWorker.render({ text: 'A1', audio: wavBytes, _user: 'A' }),
        rrVoiceWorker.render({ text: 'B1', audio: wavBytes, _user: 'B' }),
        rrVoiceWorker.render({ text: 'A2', audio: wavBytes, _user: 'A' }),
        rrVoiceWorker.render({ text: 'B2', audio: wavBytes, _user: 'B' }),
        rrVoiceWorker.render({ text: 'C1', audio: wavBytes, _user: 'C' }),
    ];
    for (let step = 0; step < 6; step++) {
        for (let i = 0; i < 40 && voiceReleases.length <= step; i++) await new Promise(r => setTimeout(r, 10));
        voiceReleases[step]();
    }
    await Promise.all([vSeedP, ...vQueuePs]);
    assert.deepEqual(
        voiceServedUsers.slice(1, 4),
        ['A1', 'B1', 'C1'],
        `B8: 3-user voice worker RR must serve A1, B1, C1 before repeating A2/B2 (got ${voiceServedUsers.join(', ')})`,
    );

    // 6. B9: gate revoke --sessions & POST /__gate/lock bump authEpoch; statusFor() caps remainingSeconds at SESSION_MAX_AGE
    let b9Now = 1_700_000_000_000;
    const b9StatePath = path.join(tmp, 'b9', 'state.json');
    const b9Store = createGateStore({ statePath: b9StatePath, lock: false, now: () => b9Now, log: () => {} });
    const b9Streams = {
        destroyForSession: () => {},
        destroyForSessions: () => {},
    };
    const b9Sessions = createSessionManager({
        store: b9Store,
        streams: b9Streams,
        now: () => b9Now,
        getPasswordMinLength: () => 12,
    });
    const b9Admin = b9Store.state.accounts[0];
    b9Admin.idleMinutes = 60; // 3600s idle window
    let mintedCookie = '';
    const fakeSetRes = { setHeader: (_k, v) => { mintedCookie = String(v).split(';')[0]; } };
    const b9Sess = b9Sessions.startSession(fakeSetRes, 'password', null, b9Admin);

    // Advance to 90s before 30-day SESSION_MAX_AGE hard cap and touch session -> remainingSeconds MUST cap at <= 90, NOT 3600!
    b9Now += SESSION_MAX_AGE - 90_000;
    b9Sess.lastActive = b9Now;
    const capStatus = b9Sessions.statusFor({ headers: { cookie: mintedCookie } }, '');
    assert.equal(capStatus.locked, false);
    assert.ok(capStatus.remainingSeconds > 0 && capStatus.remainingSeconds <= 90, `B9: statusFor() must cap remainingSeconds at SESSION_MAX_AGE (got ${capStatus.remainingSeconds})`);

    // POST /__gate/lock must bump authEpoch!
    const epochBeforeLock = b9Sessions.getAuthEpoch(b9Admin.id);
    const b9RouteHandler = createGateRouteHandler({
        store: b9Store,
        sessions: b9Sessions,
        streams: b9Streams,
        throttle: createGateThrottle({ now: () => b9Now }),
        challenges: createChallengeStore({ now: () => b9Now }),
        statePath: b9StatePath,
        getPasswordMinLength: () => 12,
        now: () => b9Now,
        log: () => {},
    });
    const lockBodyStream = new PassThrough();
    lockBodyStream.end('{}');
    const lockReq = Object.assign(lockBodyStream, {
        method: 'POST',
        headers: {
            host: 'b9.example.ts.net',
            origin: 'https://b9.example.ts.net',
            cookie: mintedCookie,
            'x-depart-account': b9Admin.handle,
            'content-type': 'application/json',
        },
    });
    const lockRes = await new Promise((resolve) => {
        const res = {
            headers: {},
            setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
            writeHead(code, hdrs) { this.statusCode = code; Object.assign(this.headers, hdrs || {}); },
            end(body) { resolve({ status: this.statusCode, body: String(body || '') }); },
        };
        void b9RouteHandler(lockReq, res, new URL('https://b9.example.ts.net/__gate/lock'), 'b9.example.ts.net', 'b9.example.ts.net', '');
    });
    assert.equal(lockRes.status, 200);
    assert.equal(b9Sessions.getAuthEpoch(b9Admin.id), epochBeforeLock + 1, 'B9: POST /__gate/lock must bump authEpoch');

    // gate revoke --sessions must bump authEpoch!
    const epochBeforeRevoke = b9Sessions.getAuthEpoch(b9Admin.id);
    await executeGateAdminAction({
        store: b9Store,
        statePath: b9StatePath,
        dataRoot: path.join(tmp, 'b9'),
        getPasswordMinLength: () => 12,
        getHosts: () => ['b9.example.ts.net'],
        onAccountAuthChanged: b9Sessions.bumpAuthEpoch,
        revokeAccountSessions: b9Sessions.revokeAccountSessions,
        revokeAllSessions: b9Sessions.revokeAllSessions,
        log: () => {},
    }, 'revoke', { username: b9Admin.username, sessions: true });
    assert.equal(b9Sessions.getAuthEpoch(b9Admin.id), epochBeforeRevoke + 1, 'B9: gate revoke --sessions must bump authEpoch');

    // 7. B10: fail-closed tenantContext degrades missing/invalid role to 'member'
    assert.deepEqual(tenantContext({}), { user: 'default-user', role: 'member', isAdmin: false });
    assert.deepEqual(tenantContext({ user: { profile: { handle: 'alice' } } }), { user: 'alice', role: 'member', isAdmin: false });
    assert.deepEqual(tenantContext({ user: { profile: { handle: 'alice', role: 'superuser' } } }), { user: 'alice', role: 'member', isAdmin: false });
    assert.deepEqual(tenantContext({ user: { profile: { handle: 'default-user', role: 'admin' } } }), { user: 'default-user', role: 'admin', isAdmin: true });

    // 8. host-bridge.mjs separateProcess:true IPC pushes multiAccount live with zero state.json polling
    const ipcRoot = path.join(tmp, 'ipc-bridge');
    const ipcSrv = await createDepartServer({
        port: 0,
        dataRoot: ipcRoot,
        disableRelay: true,
        disableTidy: true,
        log: () => {},
        gate: {
            enabled: true,
            separateProcess: true,
            port: 0,
            hosts: ['ipc-bridge.example.ts.net'],
            statePath: path.join(ipcRoot, '_depart-gate', 'state.json'),
            quiet: true,
        },
    });
    const ipcAppPort = await ipcSrv.listen();
    t.after(() => ipcSrv.close());
    const ipcGate = ipcSrv.getGate();
    assert.equal(ipcGate.separateProcess, true);
    assert.ok(Number.isInteger(ipcGate.pid) && ipcGate.pid !== process.pid, 'Gate must run in an isolated OS PID');
    const ipcGateSt = await rawHttp(ipcGate.port, 'GET', '/__gate/status', { host: 'ipc-bridge.example.ts.net' });
    assert.equal(ipcGateSt.status, 200);
    assert.equal(ipcGateSt.json.gate, true);
    const pingSingle = await rawHttp(ipcAppPort, 'GET', '/api/ping', { host: `127.0.0.1:${ipcAppPort}` });
    assert.equal(pingSingle.status, 200);
    assert.equal(pingSingle.json?.multiAccount, false, 'separateProcess host-bridge must report multiAccount: false with 1 account');
    const addIpcUser = await ipcGate.adminHandle('user-add', { username: 'ipcuser' });
    assert.equal(addIpcUser.ok, true);
    const pingMulti = await rawHttp(ipcAppPort, 'GET', '/api/ping', { host: `127.0.0.1:${ipcAppPort}` });
    assert.equal(pingMulti.status, 200);
    assert.equal(pingMulti.json?.multiAccount, true, 'separateProcess host-bridge must push updated multiAccount: true over IPC');
    const ipcGatePid = ipcGate.pid;
    await ipcSrv.close();
    let gateStillAlive = false;
    try { process.kill(ipcGatePid, 0); gateStillAlive = true; } catch { gateStillAlive = false; }
    assert.equal(gateStillAlive, false, `Gate child PID ${ipcGatePid} must exit cleanly with zero orphans`);
});

test('Playtest P2-1, P3-10 & P3-11f regressions: password-only Gate unlock, non-443 host:port invite URLs, and clean proxied SSE EOF on lock', async (t) => {
    const { parseSafeRequestPath } = await import('../server/gate/http-utils.mjs');
    const { createGate } = await import('../server/gate/index.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-p2-1-p3-10-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    let upstreamSseRes = null;
    const fakeUpstream = http.createServer((req, res) => {
        if (req.url === '/api/events') {
            upstreamSseRes = res;
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.write(': connected\n\n');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });
    await new Promise(r => fakeUpstream.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { fakeUpstream.closeAllConnections?.(); fakeUpstream.close(() => r()); }));

    // 1. P2-1: Password-only Gate returns hasPasskeys: false, expandPassword: true on unlock & status; switches once a passkey exists for the host
    const statePath = path.join(tmp, '_depart-gate', 'state.json');
    const gate = createGate({
        port: 0,
        upstreamPort: fakeUpstream.address().port,
        hosts: () => ['pw-only.example.ts.net', 'localhost:18443'],
        statePath,
        proxySecret: 'p2-1-playtest-proxy-secret-0123456789',
        log: () => {},
    });
    const gatePort = await gate.listen();
    t.after(() => gate.close());
    assert.equal((await gate.adminHandle('user-password', { username: 'admin', password: 'lantern-pw-only-pass-1' })).ok, true);

    const statusLocked = await rawHttp(gatePort, 'GET', '/__gate/status', { host: 'pw-only.example.ts.net' });
    assert.equal(statusLocked.status, 200);
    assert.equal(statusLocked.json.locked, true);
    assert.equal(statusLocked.json.password, true);
    assert.equal(statusLocked.json.hasPasskeys, false, 'P2-1: password-only /__gate/status must report hasPasskeys: false');

    const unlockPage = await rawHttp(gatePort, 'GET', '/', {
        host: 'pw-only.example.ts.net',
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
    });
    assert.equal(unlockPage.status, 200);
    assert.match(unlockPage.text, /"hasPasskeys":false/, 'P2-1: password-only unlock page must embed hasPasskeys: false');
    assert.match(unlockPage.text, /"expandPassword":true/, 'P2-1: password-only unlock page must auto-expand password form');

    // Once a passkey exists on pw-only.example.ts.net, hasPasskeys becomes true and expandPassword defaults to false
    gate.state.accounts[0].credentials.push({
        id: 'p2-1-cred-1',
        rpId: 'pw-only.example.ts.net',
        label: 'Mac',
        publicKey: {},
        alg: -7,
        counter: 0,
        createdAt: Date.now(),
    });
    const statusWithKey = await rawHttp(gatePort, 'GET', '/__gate/status', { host: 'pw-only.example.ts.net' });
    assert.equal(statusWithKey.json.hasPasskeys, true, 'P2-1: host with registered passkey must report hasPasskeys: true');
    const unlockWithKey = await rawHttp(gatePort, 'GET', '/', {
        host: 'pw-only.example.ts.net',
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
    });
    assert.match(unlockWithKey.text, /"hasPasskeys":true/);
    assert.match(unlockWithKey.text, /"expandPassword":false/);
    // A different allowed host without passkeys still reports hasPasskeys: false & expandPassword: true!
    const statusOtherHost = await rawHttp(gatePort, 'GET', '/__gate/status', { host: 'localhost:18443' });
    assert.equal(statusOtherHost.status, 200);
    assert.equal(statusOtherHost.json.hasPasskeys, false, 'P2-1/P3-10: host without passkeys must report hasPasskeys: false');

    // 2. P3-10: parseSafeRequestPath enforces exact port when gate.hosts specifies host:port, and CLI preserves non-443 port in invite URL
    const okPort = parseSafeRequestPath({ url: '/__gate/status', headers: { host: 'localhost:18443' } }, ['localhost:18443']);
    assert.equal(okPort.ok, true);
    assert.equal(okPort.rpId, 'localhost');
    assert.equal(okPort.hostHeader, 'localhost:18443');
    const badPort = parseSafeRequestPath({ url: '/__gate/status', headers: { host: 'localhost:9999' } }, ['localhost:18443']);
    assert.equal(badPort.ok, false, 'P3-10: explicit host:port allowlist entry must reject wrong port');

    const cliDir = path.join(tmp, 'cli-port');
    fs.mkdirSync(cliDir, { recursive: true });
    const cliCfgWithPort = path.join(cliDir, 'config-port.json');
    fs.writeFileSync(cliCfgWithPort, JSON.stringify({
        dataRoot: cliDir,
        gate: { enabled: true, port: 0, hosts: ['localhost:18443'] },
    }, null, 2));
    const pairWithHostPort = await execFileAsync(process.execPath, [BIN_PATH, 'gate', 'pair', '--json', '--config', cliCfgWithPort], { encoding: 'utf8' });
    const parsedHostPort = JSON.parse(pairWithHostPort.stdout);
    assert.match(parsedHostPort.url, /^https:\/\/localhost:18443\/__gate\/pair#/, 'P3-10: gate pair URL must preserve host:port from gate.hosts');

    const cliCfgBare = path.join(cliDir, 'config-bare.json');
    fs.writeFileSync(cliCfgBare, JSON.stringify({
        dataRoot: cliDir,
        gate: { enabled: true, port: 0, hosts: ['localhost'] },
    }, null, 2));
    const pairWithEnvPort = await execFileAsync(process.execPath, [BIN_PATH, 'gate', 'pair', '--json', '--config', cliCfgBare], {
        encoding: 'utf8',
        env: { ...process.env, DEPART_GATE_PUBLIC_PORT: '18443' },
    });
    const parsedEnvPort = JSON.parse(pairWithEnvPort.stdout);
    assert.match(parsedEnvPort.url, /^https:\/\/localhost:18443\/__gate\/pair#/, 'P3-10: DEPART_GATE_PUBLIC_PORT must be preserved in invite URL');

    // 3. P3-11f: Revoking a Gate session via POST /__gate/lock cleanly flushes chunked EOF on active SSE streams through a reverse proxy (reusing sub 1's Gate!)
    const revProxy = http.createServer((req, res) => {
        const up = http.request({
            host: '127.0.0.1',
            port: gatePort,
            method: req.method,
            path: req.url,
            headers: req.headers,
        }, (ans) => {
            res.writeHead(ans.statusCode || 502, ans.headers);
            ans.pipe(res);
        });
        up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(up);
    });
    await new Promise(r => revProxy.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { revProxy.closeAllConnections?.(); revProxy.close(() => r()); }));

    const loginRes = await rawHttp(revProxy.address().port, 'POST', '/__gate/password/verify', {
        host: 'pw-only.example.ts.net',
        origin: 'https://pw-only.example.ts.net',
    }, { username: 'admin', password: 'lantern-pw-only-pass-1' });
    assert.equal(loginRes.status, 200);
    const sseCookie = String((Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'][0] : loginRes.headers['set-cookie']) || '').split(';')[0];

    let sseEndedAt = 0;
    const sseEnded = new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port: revProxy.address().port,
            method: 'GET',
            path: '/api/events',
            headers: { host: 'pw-only.example.ts.net', cookie: sseCookie, accept: 'text/event-stream' },
        }, (res) => {
            assert.equal(res.statusCode, 200);
            res.once('data', () => {
                // Once SSE is live, lock from another tab/client
                rawHttp(revProxy.address().port, 'POST', '/__gate/lock', {
                    host: 'pw-only.example.ts.net',
                    origin: 'https://pw-only.example.ts.net',
                    cookie: sseCookie,
                }, {}).catch(reject);
            });
            res.on('end', () => { sseEndedAt = Date.now(); resolve('end'); });
            res.on('close', () => { if (!sseEndedAt) sseEndedAt = Date.now(); resolve('close'); });
        });
        req.on('error', () => resolve('error'));
        req.end();
    });
    const lockStart = Date.now();
    const outcome = await Promise.race([
        sseEnded,
        new Promise((_, rej) => setTimeout(() => rej(new Error('P3-11f: proxied SSE stream hung after POST /__gate/lock')), 2000)),
    ]);
    assert.equal(outcome, 'end', 'P3-11f: revoked long SSE stream must flush clean chunked EOF through reverse proxy');
    assert.ok(sseEndedAt - lockStart < 1500, 'P3-11f: SSE stream must close promptly on session lock');
    upstreamSseRes?.destroy?.();
});

test('Wave 1 Pillar 2 regressions (throttle decay, fail-closed store & tenant/SSE, /lock missing claim, clearTailscale)', async (t) => {
    const { createGate } = await import('../server/gate/index.mjs');
    const { createGateThrottle } = await import('../server/gate/throttle.mjs');
    const { createEventBus } = await import('../server/routes/events-routes.mjs');
    const { tenantContext } = await import('../server/relay/tenant.mjs');

    // 1. Password throttle streak decays cleanly after 6 hours
    let fakeNow = 1_700_000_000_000;
    const throttle = createGateThrottle({ now: () => fakeNow });
    for (let i = 0; i < 6; i++) throttle.recordPasswordFailure('admin', 'actor1');
    assert.equal(throttle.checkPassword('admin', 'actor1').throttled, true);
    fakeNow += 6 * 60 * 60 * 1000 + 60_000; // > 6h decay window
    assert.equal(throttle.checkPassword('admin', 'actor1').throttled, false, 'streak must decay after 6h');
    throttle.recordPasswordFailure('admin', 'actor1');
    assert.equal(throttle.checkPassword('admin', 'actor1').throttled, false, 'single fresh typo after 6h decay must not re-lock immediately');

    // 2. parseStateFile fails closed on corrupt non-null security fields (tailscaleLoginHash / passwordHash / credentials)
    assert.throws(
        () => parseStateFile('state.json', JSON.stringify({
            version: 2,
            accounts: [{ id: 'a1', username: 'alice', handle: 'alice', role: 'member', tailscaleLoginHash: 'not-64-hex', credentials: [] }],
        })),
        /invalid state schema/i,
        'malformed tailscaleLoginHash must fail closed instead of coercing to null',
    );
    assert.throws(
        () => parseStateFile('state.json', JSON.stringify({
            version: 2,
            accounts: [{ id: 'a1', username: 'alice', handle: 'alice', role: 'member', passwordHash: 'corrupt-hash', credentials: [] }],
        })),
        /invalid state schema/i,
        'malformed passwordHash must fail closed instead of coercing to null',
    );

    // 3. Fail-closed tenantContext & /api/events on authenticated req.user with missing handle
    assert.equal(tenantContext({ user: { profile: {} } }).user, '', 'authenticated req.user without handle must fail closed');
    const bus = createEventBus({ keepaliveMs: 60_000 });
    t.after(() => bus.close());
    let sseHandler = null;
    bus.register({ get: (_p, fn) => { sseHandler = fn; } });
    let sseStatus = 200;
    sseHandler({ user: { profile: {} } }, { status(c) { sseStatus = c; return this; }, set() { return this; }, json() {} });
    assert.equal(sseStatus, 403, 'GET /api/events must return 403 when handle is missing');

    // 4. POST /__gate/lock allows missing X-Depart-Account (cleared localStorage) while rejecting mismatch (409),
    //    and admin user-reset clearTailscale clears tailscaleLoginHash
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-w1-p2-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const up = http.createServer((_req, res) => { res.writeHead(200).end('{}'); });
    await new Promise(r => up.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => up.close(() => r())));
    const gate = createGate({
        port: 0,
        upstreamPort: up.address().port,
        hosts: () => ['p2.example.ts.net'],
        statePath: path.join(tmp, '_depart-gate', 'state.json'),
        proxySecret: 'w1-p2-proxy-secret-0123456789abcdef',
        log: () => {},
    });
    const gatePort = await gate.listen();
    t.after(() => gate.close());
    assert.equal((await gate.adminHandle('user-add', { username: 'alice', password: 'p2-valid-password-1', tailscaleLogin: 'alice@example.net' })).ok, true);
    const aliceBefore = gate.state.accounts.find(a => a.username === 'alice');
    assert.ok(aliceBefore.tailscaleLoginHash, 'alice starts with tailscaleLoginHash');

    const loginRes = await rawHttp(gatePort, 'POST', '/__gate/password/verify', {
        host: 'p2.example.ts.net',
        origin: 'https://p2.example.ts.net',
        'tailscale-user-login': 'alice@example.net',
    }, { username: 'alice', password: 'p2-valid-password-1' });
    assert.equal(loginRes.status, 200);
    const cookie = String((Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'][0] : loginRes.headers['set-cookie']) || '').split(';')[0];

    const mismatchLock = await rawHttp(gatePort, 'POST', '/__gate/lock', {
        host: 'p2.example.ts.net',
        origin: 'https://p2.example.ts.net',
        cookie,
        'tailscale-user-login': 'alice@example.net',
        'x-depart-account': 'bob',
    }, {});
    assert.equal(mismatchLock.status, 409, '/__gate/lock with mismatched X-Depart-Account must still return 409');

    const missingClaimLock = await rawHttp(gatePort, 'POST', '/__gate/lock', {
        host: 'p2.example.ts.net',
        origin: 'https://p2.example.ts.net',
        cookie,
        'tailscale-user-login': 'alice@example.net',
    }, {});
    assert.equal(missingClaimLock.status, 200, '/__gate/lock with missing X-Depart-Account must succeed so users can sign out');

    const resetRes = await gate.adminHandle('user-reset', { username: 'alice', clearTailscale: true });
    assert.equal(resetRes.ok, true);
    assert.equal(gate.state.accounts.find(a => a.username === 'alice').tailscaleLoginHash, null, 'user-reset clearTailscale must clear tailscaleLoginHash');
});

test('Round 2 Track C regressions: unlock.js conditional passkey lifecycle, neutral Gate copy/errors, help.html .dep-admin-only, and mountHelpSetup foreground Gate re-check', async (t) => {
    const { createGate } = await import('../server/gate/index.mjs');
    const { mountHelpSetup } = await import('../web/js/help.js');
    const projectRoot = path.resolve(TESTS_DIR, '..');

    // 1. Server error neutrality (zero hardcoded "Face ID" in Gate JSON errors) & help/docs markup checks
    const helpHtml = fs.readFileSync(path.join(projectRoot, 'web', 'help.html'), 'utf8');
    assert.match(helpHtml, /<span class="dep-admin-only">\s*or jump to\s*<a[^>]+data-jump-step="voices"/);
    const installMd = fs.readFileSync(path.join(projectRoot, 'docs', 'INSTALL.md'), 'utf8');
    assert.equal((installMd.match(/Story Tools -> Plot -> Character & Story Setup -> Edit rules & voices/g) || []).length, 2);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-r2-track-c-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const up = http.createServer((_req, res) => { res.writeHead(200).end('{}'); });
    await new Promise(r => up.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => up.close(() => r())));
    let fakeNow = 1_700_000_000_000;
    const gate = createGate({
        port: 0,
        upstreamPort: up.address().port,
        hosts: () => ['r2c.example.ts.net'],
        statePath: path.join(tmp, '_depart-gate', 'state.json'),
        proxySecret: 'r2-track-c-proxy-secret-0123456789abcdef',
        now: () => fakeNow,
        log: () => {},
    });
    const gatePort = await gate.listen();
    t.after(() => gate.close());
    assert.equal((await gate.adminHandle('user-password', { username: 'admin', password: 'r2-lantern-passphrase-1' })).ok, true);

    const gPost = (p, body, extra = {}) => rawHttp(gatePort, 'POST', p, {
        host: 'r2c.example.ts.net',
        origin: 'https://r2c.example.ts.net',
        ...extra,
    }, body);

    const noKeyOpts = await gPost('/__gate/auth/options', {});
    assert.equal(noKeyOpts.status, 409);
    assert.equal(/face id/i.test(noKeyOpts.json?.error || ''), false, '/auth/options 409 must not hardcode Face ID');

    const loginRes = await gPost('/__gate/password/verify', { username: 'admin', password: 'r2-lantern-passphrase-1' });
    assert.equal(loginRes.status, 200);
    const adminCookie = extractCookie(loginRes.headers);
    const rmNoPasskey = await gPost('/__gate/password/remove', {}, { cookie: adminCookie, 'x-depart-account': 'default-user' });
    assert.equal(rmNoPasskey.status, 400);
    assert.match(rmNoPasskey.json?.error || '', /passkey/i);
    assert.equal(/face id/i.test(rmNoPasskey.json?.error || ''), false, '/password/remove 400 must not hardcode Face ID');

    fakeNow += 16 * 60_000; // expire fresh window while session remains alive (20m idle)
    const stalePwSet = await gPost('/__gate/password/set', { newPassword: 'r2-lantern-passphrase-2' }, { cookie: adminCookie, 'x-depart-account': 'default-user' });
    assert.equal(stalePwSet.status, 403);
    assert.equal(stalePwSet.json?.needFresh, true);
    assert.equal(/face id/i.test(stalePwSet.json?.error || ''), false, '/password/set needFresh 403 must not hardcode Face ID');

    const staleReg = await gPost('/__gate/register/options', {}, { cookie: adminCookie, 'x-depart-account': 'default-user' });
    assert.equal(staleReg.status, 403);
    assert.equal(/face id/i.test(staleReg.json?.error || ''), false, '/register/options 403 must not hardcode Face ID');

    // 2. macOS Gate client screens: unlock.js conditional passkey lifecycle & settings.js / pair.js zero Passkey tautologies
    const makeGateDomHarness = ({ savedHandle = '', confirmCalls = [] } = {}) => {
        const storage = makeMemoryStorage(savedHandle ? [['depart_gate_account', JSON.stringify({ handle: savedHandle, username: 'admin', role: 'admin' })]] : []);
        const mkControl = (sel, initHidden = false) => {
            const handlers = new Map();
            const attrs = new Map();
            const node = {
                sel,
                id: sel.startsWith('#') ? sel.slice(1) : '',
                type: sel === '#dgate_pass' ? 'password' : 'text',
                hidden: initHidden,
                disabled: false,
                isConnected: true,
                value: '',
                textContent: '',
                className: '',
                setAttribute: (k, v) => attrs.set(k, String(v)),
                getAttribute: (k) => attrs.get(k) ?? null,
                removeAttribute: (k) => attrs.delete(k),
                addEventListener: (ev, fn) => { (handlers.get(ev) || handlers.set(ev, []).get(ev)).push(fn); },
                dispatch: async (ev) => {
                    for (const fn of handlers.get(ev) || []) await fn({ preventDefault() {}, target: node });
                },
                click() { return this.dispatch('click'); },
                focus() {},
                remove() { node.isConnected = false; },
            };
            return node;
        };
        const mountedRoots = [];
        const doc = {
            visibilityState: 'visible',
            hidden: false,
            documentElement: { dataset: { theme: 'default' }, style: { setProperty() {} } },
            body: {
                style: {},
                appendChild(root) { root.isConnected = true; mountedRoots.push(root); return root; },
            },
            head: { appendChild() {} },
            getElementById: (id) => (id === 'dgate_css' ? {} : null),
            querySelector: () => null,
            createElement: () => {
                let html = '';
                const controls = new Map();
                const ensure = (sel) => {
                    if (!controls.has(sel)) {
                        const pwHidden = sel === '#dgate_pw_panel' && /id="dgate_pw_panel"[^>]*\bhidden\b/.test(html);
                        const btnHidden = sel === '[data-go="toggle-pw"]' && /data-go="toggle-pw"[^>]*\bhidden\b/.test(html);
                        controls.set(sel, mkControl(sel, pwHidden || btnHidden));
                    }
                    return controls.get(sel);
                };
                const root = {
                    className: '',
                    dataset: {},
                    isConnected: false,
                    setAttribute() {},
                    get innerHTML() { return html; },
                    set innerHTML(v) { html = String(v); controls.clear(); },
                    remove() { root.isConnected = false; },
                    querySelector(sel) {
                        if (sel === 'h1') return mkControl('h1');
                        if (sel === '[data-go="faceid"]') return html.includes('data-go="faceid"') ? ensure(sel) : null;
                        if (sel === '[data-go="toggle-pw"]') return html.includes('data-go="toggle-pw"') ? ensure(sel) : null;
                        if (sel === '#dgate_pw_panel') return html.includes('id="dgate_pw_panel"') ? ensure(sel) : null;
                        if (sel === '[data-pw-form]') return html.includes('data-pw-form') ? ensure(sel) : null;
                        if (sel === '#dgate_user') return html.includes('id="dgate_user"') ? ensure(sel) : null;
                        if (sel === '#dgate_pass') return html.includes('id="dgate_pass"') ? ensure(sel) : null;
                        if (sel === '[data-go="pw-submit"]') return html.includes('data-go="pw-submit"') ? ensure(sel) : null;
                        if (sel === '[data-go="cancel"]') return html.includes('data-go="cancel"') ? ensure(sel) : null;
                        if (sel === '[data-go="pair"]') return html.includes('data-go="pair"') ? ensure(sel) : null;
                        if (sel === '#dgate_unlock_msg' || sel === '#dgate_settings_msg' || sel === '#dgate_pair_msg') return ensure(sel);
                        if (sel === '#dgate_idle' || sel === '#dgate_code' || sel === '[data-pair-form]' || sel === '[data-go="signout"]' || sel === '[data-go="back"]') return ensure(sel);
                        return null;
                    },
                    querySelectorAll(sel) {
                        if (sel === '[data-remove]') {
                            const m = [...html.matchAll(/data-remove="([^"]+)"/g)];
                            return m.map((hit) => {
                                const b = ensure(`[data-remove="${hit[1]}"]`);
                                b.setAttribute('data-remove', hit[1]);
                                return b;
                            });
                        }
                        return [];
                    },
                };
                return root;
            },
        };
        const authOptionBodies = [];
        const credCalls = [];
        const unlocked = [];
        const globals = {
            localStorage: storage,
            document: doc,
            location: { hostname: 'r2c.example.ts.net', pathname: '/', search: '', hash: '', origin: 'https://r2c.example.ts.net', replace() {} },
            history: { replaceState() {} },
            confirm: (msg) => { confirmCalls.push(msg); return false; },
            PublicKeyCredential: { isConditionalMediationAvailable: async () => true },
            navigator: {
                userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15',
                credentials: {
                    get: (opts) => new Promise((_resolve, reject) => {
                        credCalls.push({ mediation: opts?.mediation || 'modal', signal: opts?.signal || null });
                        opts?.signal?.addEventListener('abort', () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        }, { once: true });
                    }),
                },
            },
            window: {
                isSecureContext: true,
                PublicKeyCredential: { isConditionalMediationAvailable: async () => true },
                innerHeight: 800,
                matchMedia: () => ({ matches: false }),
            },
            getComputedStyle: () => ({ paddingTop: '20px' }),
            fetch: async (url, init = {}) => {
                const u = String(url);
                const parsed = init.body ? JSON.parse(init.body) : {};
                if (u.endsWith('/auth/options')) {
                    authOptionBodies.push(parsed);
                    return { ok: true, status: 200, json: async () => ({ challenge: 'AAAA', rpId: 'r2c.example.ts.net', timeout: 60000, allowCredentials: [] }) };
                }
                if (u.endsWith('/password/verify')) {
                    return { ok: true, status: 200, json: async () => ({ ok: true, username: parsed.username, handle: parsed.username, role: 'member' }) };
                }
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            },
        };
        return { globals, authOptionBodies, credCalls, unlocked, mountedRoots };
    };

    // 2a. Post-signout (savedAccount === null, pwPanel hidden): ZERO conditional WebAuthn calls until togglePwBtn opens #dgate_pw_panel
    const confirmPrompts = [];
    const postSignout = makeGateDomHarness({ savedHandle: '', confirmCalls: confirmPrompts });
    await withMockGlobals(postSignout.globals, async () => {
        const stamp = Date.now();
        const { AUTH_LABEL } = await import(`../server/gate/ui/rpc.js?mac=${stamp}`);
        assert.equal(AUTH_LABEL, 'Passkey');
        const { unlockScreen } = await import(`../server/gate/ui/screens/unlock.js?mac=${stamp}`);
        const { settingsScreen } = await import(`../server/gate/ui/screens/settings.js?mac=${stamp}`);
        const { pairScreen } = await import(`../server/gate/ui/screens/pair.js?mac=${stamp}`);

        const root = unlockScreen({
            setup: false,
            password: true,
            hasPasskeys: true,
            expandPassword: false,
            host: 'r2c.example.ts.net',
            auto: true,
            onUnlocked: (_el, res) => postSignout.unlocked.push(res),
        });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(root.querySelector('#dgate_pw_panel').hidden, true);
        assert.equal(postSignout.authOptionBodies.length, 0, 'Hidden #dgate_pw_panel after sign-out must NOT fire conditional /auth/options');
        assert.equal(postSignout.credCalls.length, 0, 'Hidden #dgate_pw_panel after sign-out must NOT call navigator.credentials.get');

        // Revealing #dgate_pw_panel via "Use username & password" arms conditional autofill cleanly
        await root.querySelector('[data-go="toggle-pw"]').click();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(root.querySelector('#dgate_pw_panel').hidden, false);
        assert.equal(postSignout.authOptionBodies.length, 1);
        assert.equal(postSignout.authOptionBodies[0].conditional, true);
        assert.equal(postSignout.credCalls.length, 1);
        assert.equal(postSignout.credCalls[0].mediation, 'conditional');

        // Submitting password form aborts conditional passkey and signs in cleanly
        root.querySelector('#dgate_user').value = 'player1';
        root.querySelector('#dgate_pass').value = 'Moonbeam-Gate-2026!';
        await root.querySelector('[data-pw-form]').dispatch('submit');
        assert.equal(postSignout.credCalls[0].signal?.aborted, true, 'Password submit must abort pending conditional WebAuthn');
        assert.equal(postSignout.unlocked.length, 1);
        assert.equal(postSignout.unlocked[0].handle, 'player1');

        // Direct /__gate/password (expandPassword: true) arms conditional passkey immediately because #dgate_pw_panel is open
        unlockScreen({
            setup: false,
            password: true,
            hasPasskeys: true,
            expandPassword: true,
            host: 'r2c.example.ts.net',
            auto: true,
            onUnlocked: () => {},
        });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(postSignout.authOptionBodies.length, 2, 'expandPassword:true must arm conditional passkey on mount');

        // Verify macOS settingsScreen & pairScreen copy contains zero "Passkey passkey" / "Add Passkey or a passkey" tautologies
        const settingsNoKey = settingsScreen({ username: 'admin', handle: 'default-user', role: 'admin', hasPassword: true, passkeys: [] });
        assert.match(settingsNoKey.innerHTML, /Add a passkey before removing your password\./);
        assert.equal(/Add Passkey or a passkey/i.test(settingsNoKey.innerHTML), false);

        const settingsWithKey = settingsScreen({
            username: 'admin', handle: 'default-user', role: 'admin', hasPassword: true,
            passkeys: [{ id: 'k1', label: 'Mac', created: 1000, lastUsed: 2000, rpId: 'r2c.example.ts.net' }],
        });
        await settingsWithKey.querySelectorAll('[data-remove]')[0].click();
        assert.equal(confirmPrompts[0], 'Remove this passkey?');

        const wrongHostPair = pairScreen({ wrongHost: true, host: 'r2c.example.ts.net' });
        assert.match(wrongHostPair.innerHTML, /Your saved passkeys belong to a different address/);
        assert.equal(/Passkey passkeys/i.test(wrongHostPair.innerHTML), false);
    });

    // 2b. Session-locked auto-modal passkey + clicking togglePwBtn aborts modalCtl and arms conditional autofill without blocking password submit
    const lockedHarness = makeGateDomHarness({ savedHandle: 'default-user' });
    await withMockGlobals(lockedHarness.globals, async () => {
        const { unlockScreen } = await import(`../server/gate/ui/screens/unlock.js?locked=${Date.now()}`);
        const root = unlockScreen({
            setup: false,
            password: true,
            hasPasskeys: true,
            expandPassword: false,
            host: 'r2c.example.ts.net',
            auto: true,
            onUnlocked: (_el, res) => lockedHarness.unlocked.push(res),
        });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(lockedHarness.credCalls.length, 1);
        assert.equal(lockedHarness.credCalls[0].mediation, 'modal');

        await root.querySelector('[data-go="toggle-pw"]').click();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(lockedHarness.credCalls[0].signal?.aborted, true, 'togglePwBtn must abort pending modal WebAuthn');
        assert.equal(root.querySelector('[data-go="faceid"]').disabled, false);
        assert.equal(lockedHarness.credCalls.length, 2);
        assert.equal(lockedHarness.credCalls[1].mediation, 'conditional');
    });

    // 3. mountHelpSetup foreground visibilitychange / pageshow Gate re-check (remote lock + account mismatch + destroy cleanup)
    const docListeners = new Map();
    const winListeners = new Map();
    const replacedUrls = [];
    const helpDoc = {
        hidden: false,
        body: { classList: { toggle() {} } },
        getElementById: () => null,
        addEventListener: (ev, fn) => { (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push(fn); },
        removeEventListener: (ev, fn) => {
            const arr = docListeners.get(ev);
            if (arr) docListeners.set(ev, arr.filter(f => f !== fn));
        },
    };
    const helpWin = {
        addEventListener: (ev, fn) => { (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn); },
        removeEventListener: (ev, fn) => {
            const arr = winListeners.get(ev);
            if (arr) winListeners.set(ev, arr.filter(f => f !== fn));
        },
    };
    await withMockGlobals({
        document: helpDoc,
        window: helpWin,
        location: { replace: (u) => replacedUrls.push(u) },
    }, async () => {
        let gateSt = { gate: true, locked: false, account: { handle: 'default-user' } };
        let checkGateCalls = 0;
        const lockedStatuses = [];
        const helpRoot = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
        const wiz = mountHelpSetup(helpRoot, {
            api: {
                gateEnabled: true,
                setAccountHandle() {},
                checkGate: async () => { checkGateCalls++; return gateSt; },
                onLocked: async (st) => { lockedStatuses.push(st); return true; },
                ping: async () => ({ version: '0.1.0', user: { handle: 'default-user', isAdmin: true } }),
                status: async () => ({ ok: true, presets: [], detected: [], current: { connected: true, host: '127.0.0.1', port: 5011 } }),
                downloadStatus: async () => ({ ok: true, download: { state: 'idle' } }),
            },
        });
        await new Promise(r => setTimeout(r, 25));
        const baseChecks = checkGateCalls;

        // Backgrounding tab must NOT poll checkGate while hidden
        helpDoc.hidden = true;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        assert.equal(checkGateCalls, baseChecks);

        // Remote session revocation while hidden -> foreground visibilitychange + pageshow coalesce into 1 check and invoke onLocked
        gateSt = { gate: true, locked: true };
        helpDoc.hidden = false;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        for (const fn of winListeners.get('pageshow') || []) fn({ persisted: true });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(checkGateCalls, baseChecks + 1, 'overlapping visibilitychange + pageshow must coalesce into 1 checkGate call');
        assert.equal(lockedStatuses.length, 1);
        assert.equal(lockedStatuses[0]?.locked, true);

        // Account switch while unlocked -> foreground visibilitychange redirects to RECONNECT_URL
        gateSt = { gate: true, locked: false, account: { handle: 'player1' } };
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        await new Promise(r => setTimeout(r, 25));
        assert.deepEqual(replacedUrls, ['/?reconnect=1']);

        // destroy() removes both listeners cleanly
        wiz.destroy();
        const afterDestroyChecks = checkGateCalls;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        for (const fn of winListeners.get('pageshow') || []) fn({ persisted: true });
        assert.equal(checkGateCalls, afterDestroyChecks);
    });
});

test('Gate asset trimming: 404 on /__gate/text.js & /__gate/prompt-presets.mjs, inline dom.js esc, and 6 modulepreloads in page.html', async (t) => {
    const { getGateAsset, renderPage } = await import('../server/gate/assets.mjs');
    const { esc } = await import('../server/gate/ui/dom.js');

    // 1. Inline escapeHtml helper in dom.js matches exact HTML escaping without /text.js
    assert.equal(esc('<script>"a" & \'b\'</script>'), '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');
    assert.equal(esc(null), '');
    assert.equal(esc(undefined), '');
    assert.equal(getGateAsset('/text.js'), null, '/text.js must be removed from Gate FILE_ASSETS');
    assert.equal(getGateAsset('/prompt-presets.mjs'), null, '/prompt-presets.mjs must be removed from Gate FILE_ASSETS');

    const domAsset = getGateAsset('/ui/dom.js');
    assert.ok(domAsset?.text);
    assert.equal(domAsset.headers['Cache-Control'], 'no-store');
    assert.equal(domAsset.text.includes('/__gate/text.js'), false, 'dom.js must not import /__gate/text.js');
    assert.equal(domAsset.text.includes('shared/lib/text.js'), false, 'dom.js must not reference shared/lib/text.js');

    // 2. page.html includes all 6 Gate JS modulepreloads
    const preloads = [
        '/__gate/client.js',
        '/__gate/session.js',
        '/__gate/theme-tokens.js',
        '/__gate/ui/dom.js',
        '/__gate/ui/rpc.js',
        '/__gate/ui/recovery.js',
    ];
    const html = renderPage({ view: 'unlock' });
    for (const href of preloads) {
        assert.ok(
            html.includes(`<link rel="modulepreload" href="${href}">`),
            `page.html must include modulepreload for ${href}`,
        );
    }

    // 3. Live Gate HTTP responses: 404 for removed assets, 200 + no-store for all 6 preloaded modules and unlock page
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-gate-trim-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const { srv } = await startTestServer(t, {
        prefix: 'dep-gate-trim-srv-',
        dataRoot: tmp,
        disableRelay: true,
        gate: {
            enabled: true,
            separateProcess: false,
            port: 0,
            hosts: ['gate-trim.example.ts.net'],
            statePath: path.join(tmp, '_depart-gate', 'state.json'),
            log: () => {},
        },
    });
    const gatePort = srv.getGate().server.address().port;
    const gGet = (p) => rawHttp(gatePort, 'GET', p, { host: 'gate-trim.example.ts.net' });

    assert.equal((await gGet('/__gate/text.js')).status, 404, 'GET /__gate/text.js must return 404');
    assert.equal((await gGet('/__gate/prompt-presets.mjs')).status, 404, 'GET /__gate/prompt-presets.mjs must return 404');
    const unlockRes = await gGet('/__gate/unlock');
    assert.equal(unlockRes.status, 200);
    assert.equal(unlockRes.headers['cache-control'], 'no-store');
    for (const href of preloads) {
        assert.ok(unlockRes.text.includes(`<link rel="modulepreload" href="${href}">`), `live unlock HTML must preload ${href}`);
        const modRes = await gGet(href);
        assert.equal(modRes.status, 200, `preloaded module ${href} must return 200`);
        assert.equal(modRes.headers['cache-control'], 'no-store', `${href} must keep Cache-Control: no-store`);
    }
});
