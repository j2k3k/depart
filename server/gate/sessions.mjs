/**
 * Depart Gate: Session lifecycle, auth-epoch TOCTOU tracking, Tailscale trust & TOFU pinning,
 * credential lookups, and `/__gate/status` payload builder.
 */
import { SESSION_MAX_AGE, sessionExpiresAt } from './store.mjs';
import { COOKIE, parseCookies, randomId, safeEqual, sessionCookieHeader, sha256hex } from './http-utils.mjs';

const PASSWORD_FRESH_MS = 10 * 60000;
const SENSITIVE_FRESH_MS = 5 * 60000;

export function createSessionManager({
    store,
    streams,
    now = Date.now,
    tailscaleServe,
    getPasswordMinLength,
}) {
    const authEpochs = new Map(); // accountId -> monotonic counter bumped on password/lock/revoke/reset/remove

    const getAuthEpoch = (accountId) => authEpochs.get(accountId) || 0;
    const bumpAuthEpoch = (accountId) => {
        if (!accountId) return;
        authEpochs.set(accountId, (authEpochs.get(accountId) || 0) + 1);
    };
    const pruneAuthEpoch = (accountId) => {
        if (!accountId) return;
        authEpochs.delete(accountId);
    };

    /* Tailscale header trust (ONLY *.ts.net hosts when tailscaleServe is not explicitly false) */
    function isTailscaleTrusted(rpId) {
        if (tailscaleServe === false) return false;
        return String(rpId || '').toLowerCase().endsWith('.ts.net');
    }

    function trustedTailscaleLogin(req, rpId) {
        if (!isTailscaleTrusted(rpId)) return '';
        const raw = req.headers['tailscale-user-login'];
        return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    }

    function tailscalePinMatches(account, login) {
        if (!account?.tailscaleLoginHash) return true;
        return Boolean(login) && safeEqual(sha256hex(login), account.tailscaleLoginHash);
    }

    /** Unified Tailscale pin-on-first-use helper shared by all 4 sign-in / enrollment paths. */
    function pinTailscaleIfUnset(account, login) {
        if (account && !account.tailscaleLoginHash && login) {
            account.tailscaleLoginHash = sha256hex(login);
            return true;
        }
        return false;
    }

    /** Pre-auth filter enforced only when EVERY account has a Tailscale pin. */
    function passesPreAuthTailscaleFilter(login) {
        const accounts = store.state.accounts;
        if (accounts.length === 0 || !accounts.every(a => Boolean(a.tailscaleLoginHash))) {
            return true;
        }
        const loginHash = login ? sha256hex(login) : '';
        return Boolean(loginHash) && accounts.some(a => safeEqual(loginHash, a.tailscaleLoginHash));
    }

    function currentSessionAndAccount(req, login = '') {
        const token = parseCookies(req.headers.cookie)[COOKIE];
        if (!token) return { session: null, account: null, tailscaleMismatch: false };
        const hash = sha256hex(token);
        const session = store.sessions.find(s => typeof s.hash === 'string' && safeEqual(s.hash, hash));
        if (!session || !store.sessionAlive(session)) {
            return { session: null, account: null, tailscaleMismatch: false };
        }
        const account = store.findAccountById(session.accountId);
        if (!account) return { session: null, account: null, tailscaleMismatch: false };
        if (!tailscalePinMatches(account, login)) {
            return { session: null, account: null, tailscaleMismatch: true };
        }
        return { session, account, tailscaleMismatch: false };
    }

    function startSession(res, how, existing, account, { credId = null, saveState = true } = {}) {
        const t = now();
        const prior = (existing && existing.accountId === account.id && store.sessionAlive(existing, t)) ? existing : null;
        if (existing) {
            store.sessions = store.sessions.filter(s => s.hash !== existing.hash);
            streams.destroyForSession(existing.hash);
        }
        const token = randomId(32);
        const session = {
            hash: sha256hex(token),
            accountId: account.id,
            created: prior ? prior.created : t,
            lastActive: t,
            passwordAt: how === 'password' ? t : (prior?.passwordAt || 0),
            passkeyAt: how === 'passkey' ? t : (prior?.passkeyAt || 0),
            pairAt: how === 'pair' ? t : (prior?.pairAt || 0),
            credId: how === 'passkey' ? (credId || null) : (how === 'password' ? null : (prior?.credId || null)),
        };
        store.sessions.push(session);
        store.saveSessionsNow();
        account.lastLoginAt = t;
        if (saveState) store.saveStateNow();
        res.setHeader('Set-Cookie', sessionCookieHeader(token, SESSION_MAX_AGE / 1000));
        return session;
    }

    function touch(session) {
        session.lastActive = now();
        store.saveSessionsSoon();
    }

    function revokeSingleSession(sessionHash) {
        if (!sessionHash) return false;
        const before = store.sessions.length;
        store.sessions = store.sessions.filter(s => s.hash !== sessionHash);
        streams.destroyForSession(sessionHash);
        if (store.sessions.length !== before) {
            store.saveSessionsNow();
            return true;
        }
        return false;
    }

    function revokeAccountSessions(accountId, { exceptHash = null, credId = null } = {}) {
        const removedHashes = new Set();
        const kept = [];
        for (const s of store.sessions) {
            const matchesAccount = s.accountId === accountId && s.hash !== exceptHash;
            const matchesCred = credId === null || s.credId === credId;
            if (matchesAccount && matchesCred) {
                removedHashes.add(s.hash);
            } else {
                kept.push(s);
            }
        }
        store.sessions = kept;
        streams.destroyForSessions(removedHashes);
        if (removedHashes.size > 0) store.saveSessionsNow();
        return removedHashes.size;
    }

    /** Atomically revokes ALL sessions (including any orphaned sessions) in one `sessions.json` write. */
    function revokeAllSessions() {
        const removedHashes = new Set(store.sessions.map(s => s.hash));
        store.sessions = [];
        streams.destroyForSessions(removedHashes);
        if (removedHashes.size > 0) store.saveSessionsNow();
        return removedHashes.size;
    }

    function hasAnyPasskey() {
        return store.state.accounts.some(a => a.credentials.length > 0);
    }

    function hasAnyPassword() {
        return store.state.accounts.some(a => Boolean(a.passwordHash));
    }

    function freshForSetup(session) {
        return !!session && now() - Math.max(session.passwordAt || 0, session.passkeyAt || 0, session.pairAt || 0) < PASSWORD_FRESH_MS;
    }

    function freshForSensitive(session) {
        return !!session && now() - Math.max(session.passwordAt || 0, session.passkeyAt || 0, session.pairAt || 0) < SENSITIVE_FRESH_MS;
    }

    function freshForPairOrPasskey(session) {
        return !!session && now() - Math.max(session.passkeyAt || 0, session.pairAt || 0) < PASSWORD_FRESH_MS;
    }

    function allHostCredentials(rpId = '') {
        const host = String(rpId || '').toLowerCase();
        const out = [];
        for (const account of store.state.accounts) {
            for (const c of account.credentials) {
                if (!host || !c.rpId || String(c.rpId).toLowerCase() === host) {
                    out.push(c);
                }
            }
        }
        return out;
    }

    function accountHostCredentials(account, rpId = '') {
        const host = String(rpId || '').toLowerCase();
        return (account?.credentials || []).filter(c => !host || !c.rpId || String(c.rpId).toLowerCase() === host);
    }

    function unlockData(rpId = '', { expandPassword = false } = {}) {
        const hasHostPasskeys = allHostCredentials(rpId).length > 0;
        const hasPw = hasAnyPassword();
        return {
            view: 'unlock',
            setup: !hasAnyPasskey() && !hasPw,
            password: hasPw,
            hasPasskeys: hasHostPasskeys,
            expandPassword: Boolean((expandPassword || !hasHostPasskeys) && hasPw),
            host: rpId,
        };
    }

    function statusFor(req, login = '', rpId = '') {
        const { session, account } = currentSessionAndAccount(req, login);
        const hasHostPasskeys = allHostCredentials(rpId).length > 0;
        if (!session || !account) {
            return {
                gate: true,
                locked: true,
                setup: !hasAnyPasskey() && !hasAnyPassword(),
                password: hasAnyPassword(),
                hasPasskeys: hasHostPasskeys,
            };
        }
        return {
            gate: true,
            locked: false,
            setup: account.credentials.length === 0 && !account.passwordHash,
            password: hasAnyPassword(),
            hasPasskeys: hasHostPasskeys,
            hasPassword: Boolean(account.passwordHash),
            passwordMinLength: getPasswordMinLength(),
            idleMinutes: account.idleMinutes,
            remainingSeconds: Math.max(0, Math.round((sessionExpiresAt(session, account) - now()) / 1000)),
            passkeys: account.credentials.length,
            multiAccount: store.state.accounts.length > 1,
            account: {
                id: account.id,
                username: account.username,
                handle: account.handle,
                role: account.role,
            },
        };
    }

    return {
        getAuthEpoch,
        bumpAuthEpoch,
        pruneAuthEpoch,
        trustedTailscaleLogin,
        tailscalePinMatches,
        pinTailscaleIfUnset,
        passesPreAuthTailscaleFilter,
        currentSessionAndAccount,
        startSession,
        touch,
        revokeSingleSession,
        revokeAccountSessions,
        revokeAllSessions,
        hasAnyPasskey,
        hasAnyPassword,
        freshForSetup,
        freshForSensitive,
        freshForPairOrPasskey,
        allHostCredentials,
        accountHostCredentials,
        unlockData,
        statusFor,
    };
}
