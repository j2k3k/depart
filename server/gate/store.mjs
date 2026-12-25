/**
 * Depart Gate: 3-file persistence (`state.json` v2, transient `sessions.json`, per-statePath `state.lock`).
 *
 * Durability & Concurrency Invariants:
 *  - `state.json` (v2, 0o600, backed up): accounts, scrypt hashes, WebAuthn credentials, per-account idleMinutes,
 *    Tailscale login pins, and retired handle tombstones.
 *  - `sessions.json` (transient, 0o600, excluded from backups): active sessions capped at 10/account and 100 global.
 *  - `state.lock` (O_EXCL PID lock, sibling of `statePath`): Gate holds a lifetime lock as the sole writer while running.
 *    Offline CLI acquires `state.lock` for atomic read-modify-write and releases immediately.
 *  - Automatic zero-loss `v1 -> v2` migration preserves `v1.userId` -> `account.id` (keeping existing Face ID passkeys
 *    valid!), maps `default-user` untouched as `admin`, and moves live sessions into `sessions.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, isPidAlive, safeChmodSync, safeMkdirSync, sleepSync } from '../platform.mjs';
import { randomId, unlinkRegularFileSync } from './crypto-utils.mjs';
import { revokePairingCode } from './pairing.mjs';
import { handleFromUsername, isValidHandle, isValidUsername, normalizeUsername, parsePasswordHash } from './password.mjs';

const DAY = 86400000;
export const SESSION_MAX_AGE = 30 * DAY;
export const IDLE_CHOICES = [5, 20, 60, 240, 720];
const DEFAULT_IDLE_MINUTES = 20;
export const MAX_SESSIONS_PER_ACCOUNT = 10;
export const MAX_SESSIONS_GLOBAL = 100;

const LOCK_MAX_ATTEMPTS = 10;
const LOCK_BACKOFF_MS = 20;

export function sessionsFilePath(statePath) {
    return path.join(path.dirname(statePath), 'sessions.json');
}

export function lockFilePath(statePath) {
    return path.join(path.dirname(statePath), 'state.lock');
}

function accountIdleMs(account) {
    const mins = IDLE_CHOICES.includes(account?.idleMinutes) ? account.idleMinutes : DEFAULT_IDLE_MINUTES;
    return mins * 60000;
}

/** Canonical expiry timestamp (ms) shared by sessionAlive(), statusFor(), and stream sweeping. */
export function sessionExpiresAt(session, account) {
    if (!session || !account) return 0;
    return Math.min(session.lastActive + accountIdleMs(account), session.created + SESSION_MAX_AGE);
}

function assertNotSymlink(filePath) {
    try {
        const st = fs.lstatSync(filePath);
        if (!st.isFile()) {
            throw new Error(`Refusing to access non-regular file or symlink: ${filePath}`);
        }
    } catch (err) {
        if (err?.code === 'ENOENT') return;
        throw err;
    }
}

function readLockJson(filePath) {
    let stat;
    try {
        stat = fs.lstatSync(filePath);
    } catch (err) {
        return err?.code === 'ENOENT' ? { status: 'missing' } : { status: 'error', error: err };
    }
    if (!stat.isFile()) return { status: 'non-file', stat };
    try {
        return { status: 'ok', stat, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
    } catch (err) {
        if (err?.code === 'ENOENT') return { status: 'missing' };
        return { status: 'corrupt', stat, error: err };
    }
}

export function acquireStateLock(statePath) {
    const lockPath = lockFilePath(statePath);
    safeMkdirSync(path.dirname(lockPath), { mode: 0o700 });
    const token = randomId(16);
    const payload = JSON.stringify({ pid: process.pid, token, created: Date.now() });
    let lastHolderPid = 0;

    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
        try {
            const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
            try {
                fs.writeFileSync(fd, payload, 'utf8');
            } finally {
                fs.closeSync(fd);
            }
            safeChmodSync(lockPath, 0o600);
            let released = false;
            return {
                lockPath,
                release() {
                    if (released) return;
                    released = true;
                    const cur = readLockJson(lockPath);
                    if (cur.status === 'ok' && cur.data?.token === token) {
                        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
                    }
                },
            };
        } catch (err) {
            if (err?.code !== 'EEXIST') throw err;
            const cur = readLockJson(lockPath);
            if (cur.status === 'missing') {
                if (attempt + 1 < LOCK_MAX_ATTEMPTS) sleepSync(LOCK_BACKOFF_MS);
                continue;
            }
            if (cur.status === 'non-file') {
                throw new Error(`Refusing to use symlink or non-file lock: ${lockPath}`);
            }
            // Corrupt or mid-write lock file: wait briefly before declaring busy or reclaiming after 2s.
            if (cur.status === 'corrupt' && Date.now() - cur.stat.mtimeMs < 2000) {
                if (attempt + 1 < LOCK_MAX_ATTEMPTS) {
                    sleepSync(LOCK_BACKOFF_MS);
                    continue;
                }
                const busy = new Error(`Gate state lock is busy (${lockPath})`);
                busy.code = 'STATE_LOCKED';
                throw busy;
            }
            const holder = cur.status === 'ok' ? cur.data : null;
            const holderPid = Number(holder?.pid);
            if (holder && isPidAlive(holderPid)) {
                lastHolderPid = holderPid;
                // Same process can never release synchronously while waiting; fail fast.
                if (holderPid === process.pid || attempt + 1 >= LOCK_MAX_ATTEMPTS) {
                    const busy = new Error(`Gate state is locked by running process PID ${holderPid}`);
                    busy.code = 'STATE_LOCKED';
                    busy.pid = holderPid;
                    throw busy;
                }
                sleepSync(LOCK_BACKOFF_MS);
                continue;
            }
            // Stale lock (owner PID is dead): serialize reclaim through an O_EXCL guard so two
            // concurrent starters never unlink each other's newly created state.lock.
            const reclaimPath = `${lockPath}.reclaim`;
            let reclaimFd = null;
            try {
                reclaimFd = fs.openSync(reclaimPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
                try {
                    fs.writeFileSync(reclaimFd, JSON.stringify({ pid: process.pid, created: Date.now() }), 'utf8');
                } finally {
                    fs.closeSync(reclaimFd);
                }
                // Re-read lockPath under the reclaim guard to verify it is still stale.
                const recheck = readLockJson(lockPath);
                const curPid = Number(recheck.data?.pid);
                const stillStale = (recheck.status === 'ok' && !isPidAlive(curPid))
                    || (recheck.status === 'corrupt' && Date.now() - recheck.stat.mtimeMs >= 2000);
                if (stillStale) {
                    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
                }
            } catch (recErr) {
                if (recErr?.code === 'EEXIST') {
                    // Clean up an abandoned reclaim guard older than 5s with a dead PID.
                    const rCur = readLockJson(reclaimPath);
                    if ((rCur.status === 'ok' || rCur.status === 'corrupt') && Date.now() - rCur.stat.mtimeMs > 5000) {
                        if (!isPidAlive(Number(rCur.data?.pid))) {
                            try { fs.unlinkSync(reclaimPath); } catch { /* ignore */ }
                        }
                    }
                }
            } finally {
                if (reclaimFd !== null) {
                    try { fs.unlinkSync(reclaimPath); } catch { /* ignore */ }
                }
            }
            if (attempt + 1 < LOCK_MAX_ATTEMPTS) sleepSync(LOCK_BACKOFF_MS);
        }
    }
    const busy = new Error(
        lastHolderPid
            ? `Gate state is locked by running process PID ${lastHolderPid}`
            : `Could not acquire Gate state lock: ${lockPath}`,
    );
    busy.code = 'STATE_LOCKED';
    if (lastHolderPid) busy.pid = lastHolderPid;
    throw busy;
}

/** Acquires `state.lock`, removes pairing codes, `state.json`, and `sessions.json`, and releases cleanly. */
export function resetGateState(statePath) {
    const lockHandle = acquireStateLock(statePath);
    try {
        revokePairingCode({ statePath });
        const removedState = unlinkRegularFileSync(statePath);
        const removedSessions = unlinkRegularFileSync(sessionsFilePath(statePath));
        return { reset: true, removedState, removedSessions };
    } finally {
        lockHandle.release();
    }
}

export function createAccountRecord(fields = {}, now = Date.now) {
    const created = fields.created !== undefined
        ? fields.created
        : (typeof now === 'function' ? now() : now);
    return {
        id: fields.id || randomId(16),
        username: fields.username ?? 'admin',
        handle: fields.handle ?? 'default-user',
        role: fields.role ?? 'member',
        passwordHash: fields.passwordHash ?? null,
        idleMinutes: fields.idleMinutes ?? DEFAULT_IDLE_MINUTES,
        tailscaleLoginHash: fields.tailscaleLoginHash ?? null,
        credentials: Array.isArray(fields.credentials) ? fields.credentials : [],
        created,
        lastLoginAt: fields.lastLoginAt ?? null,
    };
}

function parseOptionalTimestamp(raw, fallback) {
    if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
    if (typeof raw === 'string' && !raw.trim()) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
}

function normalizeAccount(raw, now) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = typeof raw.id === 'string' && raw.id.length >= 8 ? raw.id : randomId(16);
    const username = normalizeUsername(raw.username);
    const handle = String(raw.handle || '').trim();
    const role = raw.role === 'admin' ? 'admin' : (raw.role === 'member' ? 'member' : '');
    if (!isValidUsername(username) || !isValidHandle(handle) || !role) return null;

    let passwordHash = null;
    if (raw.passwordHash !== null && raw.passwordHash !== undefined) {
        if (typeof raw.passwordHash !== 'string' || !parsePasswordHash(raw.passwordHash)) return null;
        passwordHash = raw.passwordHash;
    }

    let tailscaleLoginHash = null;
    if (raw.tailscaleLoginHash !== null && raw.tailscaleLoginHash !== undefined) {
        if (typeof raw.tailscaleLoginHash !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.tailscaleLoginHash)) return null;
        tailscaleLoginHash = raw.tailscaleLoginHash.toLowerCase();
    }

    if (raw.credentials !== undefined && !Array.isArray(raw.credentials)) return null;
    const credentials = raw.credentials ?? [];

    const idleMinutes = IDLE_CHOICES.includes(raw.idleMinutes) ? raw.idleMinutes : DEFAULT_IDLE_MINUTES;
    const created = parseOptionalTimestamp(raw.created, now());
    const lastLoginAt = parseOptionalTimestamp(raw.lastLoginAt, null);
    return createAccountRecord({
        id,
        username,
        handle,
        role,
        passwordHash,
        idleMinutes,
        tailscaleLoginHash,
        credentials,
        created,
        lastLoginAt,
    }, now);
}

export function parseStateFile(filePath, raw, { now = Date.now } = {}) {
    let data;
    try {
        data = JSON.parse(raw);
    } catch (error) {
        throw new Error(`Refusing to start: corrupt state file ${filePath} (${error.message})`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`Refusing to start: invalid state schema in ${filePath}`);
    }

    if (data.version === 1) {
        const validV1 = (data.credentials === undefined || Array.isArray(data.credentials))
            && (data.sessions === undefined || Array.isArray(data.sessions))
            && (data.owner === undefined || data.owner === null || (typeof data.owner === 'string' && /^[0-9a-f]{64}$/i.test(data.owner)));
        if (!validV1) {
            throw new Error(`Refusing to start: invalid v1 state schema in ${filePath}`);
        }
        const accountId = (typeof data.userId === 'string' && data.userId) ? data.userId : randomId(16);
        const idleMinutes = IDLE_CHOICES.includes(data.idleMinutes) ? data.idleMinutes : DEFAULT_IDLE_MINUTES;
        const ownerHash = (typeof data.owner === 'string' && /^[0-9a-f]{64}$/i.test(data.owner))
            ? data.owner.toLowerCase()
            : null;
        const adminAccount = createAccountRecord({
            id: accountId,
            username: 'admin',
            handle: 'default-user',
            role: 'admin',
            idleMinutes,
            tailscaleLoginHash: ownerHash,
            credentials: Array.isArray(data.credentials) ? data.credentials : [],
        }, now);
        const migratedSessions = (Array.isArray(data.sessions) ? data.sessions : [])
            .filter(s => s && typeof s.hash === 'string')
            .map(s => ({
                hash: s.hash,
                accountId,
                created: Number(s.created) || now(),
                lastActive: Number(s.lastActive) || now(),
                passwordAt: Number(s.passwordAt) || 0,
                passkeyAt: Number(s.passkeyAt) || 0,
                pairAt: Number(s.pairAt) || 0,
                credId: typeof s.credId === 'string' && s.credId ? s.credId : null,
            }));
        return {
            state: {
                version: 2,
                accounts: [adminAccount],
                retiredHandles: [],
            },
            migratedSessions,
            migrated: true,
        };
    }

    if (data.version !== 2 || !Array.isArray(data.accounts) || data.accounts.length === 0) {
        throw new Error(`Refusing to start: invalid state schema in ${filePath}`);
    }
    const accounts = [];
    const seenIds = new Set();
    const seenUsers = new Set();
    const seenHandles = new Set();
    for (const rawAcct of data.accounts) {
        const acct = normalizeAccount(rawAcct, now);
        if (!acct) {
            throw new Error(`Refusing to start: invalid state schema (invalid account entry) in ${filePath}`);
        }
        if (seenIds.has(acct.id) || seenUsers.has(acct.username) || seenHandles.has(acct.handle)) {
            throw new Error(`Refusing to start: duplicate account identity in ${filePath}`);
        }
        seenIds.add(acct.id);
        seenUsers.add(acct.username);
        seenHandles.add(acct.handle);
        accounts.push(acct);
    }
    const retiredHandles = Array.isArray(data.retiredHandles)
        ? [...new Set(data.retiredHandles.filter(h => typeof h === 'string' && h.length > 0))]
        : [];
    return {
        state: {
            version: 2,
            accounts,
            retiredHandles,
        },
        migratedSessions: null,
        migrated: false,
    };
}

function makeFreshState(now) {
    return {
        version: 2,
        accounts: [
            createAccountRecord({
                username: 'admin',
                handle: 'default-user',
                role: 'admin',
            }, now),
        ],
        retiredHandles: [],
    };
}

function loadSessionsFile(filePath, log) {
    try {
        assertNotSymlink(filePath);
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) return [];
        return parsed.sessions.filter(s => s && typeof s.hash === 'string' && typeof s.accountId === 'string');
    } catch (err) {
        if (err?.code === 'ENOENT') return [];
        log?.(`Resetting unreadable sessions file ${filePath}: ${err.message}`);
        return [];
    }
}

export function createGateStore({
    statePath,
    seedStatePath = '',
    now = Date.now,
    log = () => {},
    lock = true,
    persistFresh = true,
}) {
    const sessionsPath = sessionsFilePath(statePath);
    const lockHandle = lock ? acquireStateLock(statePath) : null;
    let sessionsTimer = null;
    let statePersisted = false;

    function writeStateFile(data) {
        assertNotSymlink(statePath);
        atomicWriteFileSync(statePath, JSON.stringify(data, null, 1), { mode: 0o600 });
        statePersisted = true;
    }

    function writeSessionsFile(list) {
        assertNotSymlink(sessionsPath);
        atomicWriteFileSync(sessionsPath, JSON.stringify({ version: 2, sessions: list }, null, 1), { mode: 0o600 });
    }

    let state;
    let sessions = [];

    try {
        assertNotSymlink(statePath);
        let raw = null;
        try {
            raw = fs.readFileSync(statePath, 'utf8');
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                throw new Error(`Refusing to start: couldn't read ${statePath} (${err.message})`);
            }
        }

        if (raw === null) {
            if (seedStatePath && seedStatePath !== statePath && fs.existsSync(seedStatePath)) {
                assertNotSymlink(seedStatePath);
                const seeded = parseStateFile(seedStatePath, fs.readFileSync(seedStatePath, 'utf8'), { now });
                // Copy ONLY accounts & credentials (never sessions or pair codes)
                state = {
                    version: 2,
                    accounts: structuredClone(seeded.state.accounts),
                    retiredHandles: [...seeded.state.retiredHandles],
                };
                sessions = [];
                writeStateFile(state);
                writeSessionsFile(sessions);
            } else {
                state = makeFreshState(now);
                sessions = [];
                if (persistFresh) writeStateFile(state);
            }
        } else {
            const parsed = parseStateFile(statePath, raw, { now });
            state = parsed.state;
            statePersisted = true;
            if (parsed.migrated) {
                sessions = parsed.migratedSessions || [];
                writeStateFile(state);
                writeSessionsFile(sessions);
                log('Upgraded Gate state.json from v1 to v2 (preserved default-user account, passkeys, and sessions).');
            } else {
                sessions = loadSessionsFile(sessionsPath, log);
            }
        }
    } catch (err) {
        lockHandle?.release();
        throw err;
    }

    function findAccountById(id) {
        if (!id) return null;
        return state.accounts.find(a => a.id === id) || null;
    }

    function findAccountByUsername(username) {
        const norm = normalizeUsername(username);
        if (!norm) return null;
        return state.accounts.find(a => a.username === norm) || null;
    }

    function findAccountByHandle(handle) {
        if (!handle) return null;
        return state.accounts.find(a => a.handle === handle) || null;
    }

    function findAccountByCredentialId(credId) {
        if (!credId) return null;
        for (const account of state.accounts) {
            const credential = account.credentials.find(c => c.id === credId);
            if (credential) return { account, credential };
        }
        return null;
    }

    function adminAccounts() {
        return state.accounts.filter(a => a.role === 'admin');
    }

    function findPrimaryAdmin() {
        return state.accounts.find(a => a.role === 'admin') || state.accounts[0] || null;
    }

    function allocateHandle(username, dataRoot = '') {
        const base = handleFromUsername(username);
        const taken = new Set([
            ...state.accounts.map(a => a.handle.toLowerCase()),
            ...state.retiredHandles.map(h => h.toLowerCase()),
        ]);
        const collides = (candidate) => {
            if (!isValidHandle(candidate)) return true;
            if (taken.has(candidate.toLowerCase())) return true;
            if (dataRoot) {
                try {
                    if (fs.existsSync(path.join(dataRoot, candidate))) return true;
                } catch { /* ignore */ }
            }
            return false;
        };
        if (!collides(base)) return base;
        for (let n = 2; n < 10000; n++) {
            const suffix = `-${n}`;
            const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
            if (!collides(candidate)) return candidate;
        }
        throw new Error('Could not allocate a unique handle for this username.');
    }

    function sessionAlive(session, t = now()) {
        if (!session || typeof session.accountId !== 'string') return false;
        const account = findAccountById(session.accountId);
        if (!account) return false;
        return t <= sessionExpiresAt(session, account);
    }

    function pruneSessions(t = now()) {
        const alive = sessions.filter(s => sessionAlive(s, t));
        // Enforce per-account cap (newest lastActive kept)
        const byAccount = new Map();
        for (const s of alive) {
            const list = byAccount.get(s.accountId) || [];
            list.push(s);
            byAccount.set(s.accountId, list);
        }
        const capped = [];
        for (const list of byAccount.values()) {
            list.sort((a, b) => a.lastActive - b.lastActive);
            capped.push(...list.slice(-MAX_SESSIONS_PER_ACCOUNT));
        }
        capped.sort((a, b) => a.lastActive - b.lastActive);
        sessions = capped.slice(-MAX_SESSIONS_GLOBAL);
        return sessions;
    }

    function saveStateNow() {
        writeStateFile(state);
    }

    function ensurePersisted() {
        if (!statePersisted) saveStateNow();
    }

    function saveSessionsNow() {
        clearTimeout(sessionsTimer);
        sessionsTimer = null;
        pruneSessions(now());
        writeSessionsFile(sessions);
    }

    function saveSessionsSoon() {
        if (!sessionsTimer) {
            sessionsTimer = setTimeout(() => {
                try { saveSessionsNow(); } catch (e) { log(`Sessions save failed: ${e.message}`); }
            }, 5000);
            sessionsTimer.unref?.();
        }
    }

    function saveNow() {
        saveStateNow();
        saveSessionsNow();
    }

    function flush() {
        if (sessionsTimer) {
            try { saveSessionsNow(); } catch { /* ignore */ }
        }
    }

    function close() {
        flush();
        lockHandle?.release();
    }

    return {
        state,
        get sessions() { return sessions; },
        set sessions(next) { sessions = Array.isArray(next) ? next : []; },
        statePath,
        sessionsPath,
        findAccountById,
        findAccountByUsername,
        findAccountByHandle,
        findAccountByCredentialId,
        adminAccounts,
        findPrimaryAdmin,
        allocateHandle,
        sessionAlive,
        pruneSessions,
        ensurePersisted,
        saveStateNow,
        saveSessionsNow,
        saveSessionsSoon,
        saveNow,
        saveSoon: saveSessionsSoon,
        flush,
        close,
    };
}

/** Acquires `state.lock`, loads the store for an offline CLI operation, runs `fn(store)`, and closes safely. */
export async function withOfflineGateStore({ statePath, now = Date.now, log = () => {}, persistFresh = false }, fn) {
    const store = createGateStore({ statePath, now, log, lock: true, persistFresh });
    try {
        return await fn(store);
    } finally {
        store.close();
    }
}
