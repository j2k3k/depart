/**
 * Shared Gate account & pairing administration logic used by BOTH:
 *  - Live Gate (`gate.adminHandle` via loopback `/api/_admin/gate/*` -> IPC or in-process)
 *  - Offline Host CLI (`runOfflineGateAdminAction` acquiring `state.lock`)
 *
 * Keeps live and offline behavior 100% identical with zero code drift.
 */
import { deleteUserDataDir } from '../user-dirs.mjs';
import { sha256hex } from './crypto-utils.mjs';
import { createAccountRecord, withOfflineGateStore } from './store.mjs';
import {
    createPairingCode,
    listActivePairingCodes,
    revokePairingCode,
} from './pairing.mjs';
import {
    clampPasswordMinLength,
    hashPassword,
    isValidUsername,
    normalizeUsername,
} from './password.mjs';

export async function executeGateAdminAction({
    store,
    statePath,
    dataRoot = '',
    getPasswordMinLength = () => 12,
    getHosts = () => [],
    now = Date.now,
    log = () => {},
    revokeAccountSessions = null,
    revokeAllSessions = null,
    clearPwThrottle = () => {},
    onAccountAuthChanged = () => {},
    onAccountRemoved = () => {},
}, action, payload = {}) {
    const { state, sessionAlive } = store;
    const t = now();
    const minPwLen = clampPasswordMinLength(getPasswordMinLength(), 12);

    const doRevokeSessions = revokeAccountSessions || ((accountId) => {
        const before = store.sessions.length;
        store.sessions = store.sessions.filter(s => s.accountId !== accountId);
        const removed = before - store.sessions.length;
        if (removed > 0) store.saveSessionsNow();
        return removed;
    });

    const doRevokeAllSessions = revokeAllSessions || (() => {
        const removed = store.sessions.length;
        store.sessions = [];
        if (removed > 0) store.saveSessionsNow();
        return removed;
    });

    const sessionCounts = new Map();
    for (const s of store.sessions) {
        if (sessionAlive(s, t)) sessionCounts.set(s.accountId, (sessionCounts.get(s.accountId) || 0) + 1);
    }
    const summarizeAccount = (a) => ({
        id: a.id,
        username: a.username,
        handle: a.handle,
        role: a.role,
        hasPassword: Boolean(a.passwordHash),
        passkeys: a.credentials.length,
        passkeyHosts: [...new Set(a.credentials.map(c => c.rpId).filter(Boolean))],
        idleMinutes: a.idleMinutes,
        tailscalePinned: Boolean(a.tailscaleLoginHash),
        activeSessions: sessionCounts.get(a.id) || 0,
        created: a.created,
        lastLoginAt: a.lastLoginAt,
    });

    const requireAccount = (username, { fallbackPrimary = false } = {}) => {
        const account = (fallbackPrimary && !username)
            ? store.findPrimaryAdmin()
            : store.findAccountByUsername(username);
        if (!account) {
            return { account: null, error: { ok: false, status: 404, error: `Account "${username}" not found.` } };
        }
        return { account, error: null };
    };

    const invalidateAccountAuth = (account) => {
        onAccountAuthChanged(account.id);
        clearPwThrottle(account.username);
        revokePairingCode({ statePath, accountId: account.id });
        doRevokeSessions(account.id);
    };

    const issuePairing = (account) => {
        const kind = (!account.passwordHash && account.credentials.length === 0) ? 'invite' : 'repair';
        return createPairingCode({
            statePath,
            accountId: account.id,
            kind,
            ttlMs: payload.ttlMs,
            now,
        });
    };

    switch (action) {
        case 'status': {
            const activeCodes = listActivePairingCodes({ statePath, now });
            const pairings = {};
            for (const [acctId, info] of Object.entries(activeCodes)) {
                const a = store.findAccountById(acctId);
                if (a) pairings[a.username] = info;
                else if (acctId) pairings[acctId] = info;
            }
            return {
                ok: true,
                hosts: getHosts(),
                passwordMinLength: minPwLen,
                accounts: state.accounts.map(summarizeAccount),
                retiredHandles: [...state.retiredHandles],
                activePairings: pairings,
            };
        }

        case 'user-list':
            return { ok: true, accounts: state.accounts.map(summarizeAccount) };

        case 'user-add': {
            const username = normalizeUsername(payload.username);
            if (!isValidUsername(username)) {
                return { ok: false, status: 400, error: 'Invalid username. Use 2-32 lowercase letters, numbers, ".", "_", or "-" (starting with a letter or number).' };
            }
            if (store.findAccountByUsername(username)) {
                return { ok: false, status: 409, error: `Account "${username}" already exists.` };
            }
            const role = payload.role === 'admin' ? 'admin' : 'member';
            let passwordHash = null;
            if (typeof payload.password === 'string' && payload.password.length > 0) {
                try {
                    passwordHash = await hashPassword(payload.password, {
                        minLength: minPwLen,
                        username,
                    });
                } catch (err) {
                    return { ok: false, status: 400, error: err.message };
                }
            }
            const tailscaleLogin = typeof payload.tailscaleLogin === 'string' ? payload.tailscaleLogin.trim().toLowerCase() : '';
            const handle = store.allocateHandle(username, dataRoot);
            const account = createAccountRecord({
                username,
                handle,
                role,
                passwordHash,
                tailscaleLoginHash: tailscaleLogin ? sha256hex(tailscaleLogin) : null,
                created: t,
            }, now);
            state.accounts.push(account);
            store.saveStateNow();
            const pairing = payload.issueInvite !== false ? issuePairing(account) : null;
            log(`Added ${role} account "${username}" (handle: ${handle})`);
            return { ok: true, account: summarizeAccount(account), pairing };
        }

        case 'user-password': {
            const { account: target, error } = requireAccount(payload.username);
            if (error) return error;
            if (payload.clear) {
                target.passwordHash = null;
                store.saveStateNow();
                invalidateAccountAuth(target);
                log(`Cleared password for "${target.username}"`);
                return {
                    ok: true,
                    account: summarizeAccount(target),
                    warning: target.credentials.length === 0
                        ? `Account has no passkeys left; issue a sign-in link with "node bin/depart.mjs gate pair ${target.username}".`
                        : '',
                };
            }
            if (typeof payload.password !== 'string' || !payload.password.length) {
                return { ok: false, status: 400, error: 'Password is required.' };
            }
            let hashed;
            try {
                hashed = await hashPassword(payload.password, {
                    minLength: minPwLen,
                    username: target.username,
                });
            } catch (err) {
                return { ok: false, status: 400, error: err.message };
            }
            // Re-verify target account still exists after async scrypt
            const liveTarget = store.findAccountById(target.id);
            if (!liveTarget) return { ok: false, status: 404, error: `Account "${payload.username}" no longer exists.` };
            liveTarget.passwordHash = hashed;
            store.saveStateNow();
            invalidateAccountAuth(liveTarget);
            log(`Updated password for "${liveTarget.username}" via host CLI`);
            return { ok: true, account: summarizeAccount(liveTarget) };
        }

        case 'user-rename': {
            const { account: target, error } = requireAccount(payload.oldUsername);
            if (error) return error;
            const nextName = normalizeUsername(payload.newUsername);
            if (!isValidUsername(nextName)) {
                return { ok: false, status: 400, error: 'Invalid new username.' };
            }
            if (nextName !== target.username && store.findAccountByUsername(nextName)) {
                return { ok: false, status: 409, error: `Account "${nextName}" already exists.` };
            }
            const prev = target.username;
            target.username = nextName;
            store.saveStateNow();
            clearPwThrottle(prev);
            clearPwThrottle(nextName);
            log(`Renamed account "${prev}" -> "${nextName}" (handle remains "${target.handle}")`);
            return { ok: true, account: summarizeAccount(target) };
        }

        case 'user-reset': {
            const { account: target, error } = requireAccount(payload.username);
            if (error) return error;
            // Persist first-run state.json before binding pair.json to target.id.
            let clearedTailscale = false;
            if (payload.clearTailscale === true) {
                clearedTailscale = Boolean(target.tailscaleLoginHash);
                target.tailscaleLoginHash = null;
                store.saveStateNow();
            } else {
                store.ensurePersisted();
            }
            invalidateAccountAuth(target);
            const pairing = issuePairing(target);
            log(`Reset sessions${payload.clearTailscale === true ? ' & cleared Tailscale pin' : ''} & issued ${pairing.kind} link for "${target.username}"`);
            return {
                ok: true,
                account: summarizeAccount(target),
                pairing,
                ...(payload.clearTailscale === true ? { clearedTailscale } : {}),
            };
        }

        case 'user-remove': {
            const { account: target, error } = requireAccount(payload.username);
            if (error) return error;
            if (target.role === 'admin' && store.adminAccounts().length <= 1) {
                return { ok: false, status: 400, error: 'Cannot remove the last admin account.' };
            }
            state.accounts = state.accounts.filter(a => a.id !== target.id);
            if (!state.retiredHandles.includes(target.handle)) {
                state.retiredHandles.push(target.handle);
            }
            invalidateAccountAuth(target);
            onAccountRemoved(target.id);
            store.saveStateNow();
            log(`Removed account "${target.username}" (retired handle: ${target.handle})`);
            return {
                ok: true,
                removed: {
                    id: target.id,
                    username: target.username,
                    handle: target.handle,
                    role: target.role,
                },
            };
        }

        case 'pair': {
            const { account: target, error } = requireAccount(payload.username, { fallbackPrimary: true });
            if (error) return error;
            // Persist first-run state.json before binding pair.json to target.id.
            store.ensurePersisted();
            return { ok: true, account: summarizeAccount(target), pairing: issuePairing(target) };
        }

        case 'revoke': {
            if (payload.username) {
                const { account: target, error } = requireAccount(payload.username);
                if (error) return error;
                const revokedCode = revokePairingCode({ statePath, accountId: target.id });
                let revokedSessions = 0;
                if (payload.sessions) {
                    onAccountAuthChanged(target.id);
                    revokedSessions = doRevokeSessions(target.id);
                }
                return { ok: true, revokedCode, revokedSessions };
            }
            const revokedCode = revokePairingCode({ statePath });
            let revokedSessions = 0;
            if (payload.sessions) {
                for (const a of state.accounts) onAccountAuthChanged(a.id);
                revokedSessions = doRevokeAllSessions();
            }
            return { ok: true, revokedCode, revokedSessions };
        }

        default:
            return { ok: false, status: 400, error: `Unknown admin action: ${action}` };
    }
}

export async function runOfflineGateAdminAction({
    statePath,
    dataRoot = '',
    passwordMinLength = 12,
    hosts = [],
    now = Date.now,
    log = () => {},
}, action, payload = {}) {
    const result = await withOfflineGateStore({ statePath, now, log, persistFresh: false }, (store) => executeGateAdminAction({
        store,
        statePath,
        dataRoot,
        getPasswordMinLength: () => passwordMinLength,
        getHosts: () => hosts,
        now,
        log,
    }, action, payload));
    if (action === 'user-remove' && result?.ok && payload.deleteData === true && result.removed?.handle) {
        const del = deleteUserDataDir(dataRoot, result.removed.handle);
        if (del.deleted) result.dataDeleted = true;
        if (del.error) result.dataDeleteError = del.error;
    }
    return result;
}
