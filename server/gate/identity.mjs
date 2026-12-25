/**
 * Shared Gate <-> Depart signed identity boundary helpers.
 *
 * Every request proxied by Depart Gate carries an HMAC-SHA256 signature in
 * `X-Depart-Gate-Auth` covering timestamp, HTTP method, exact wire originalUrl,
 * accountId, immutable handle, role, and username. Locked PWA static assets
 * (`PUBLIC_PATHS`) are signed as `role: "anon"` so Depart maintains one
 * zero-exception invariant: non-loopback requests must carry a valid Gate MAC.
 */
import crypto from 'node:crypto';
import { PROXY_HEADER_NAMES, PROXY_HEADER_PREFIXES } from '../security/boundary.mjs';

export const GATE_AUTH_HEADER = 'x-depart-gate-auth';
export const GATE_USER_HEADER = 'x-depart-user';
export const GATE_ACCOUNT_ID_HEADER = 'x-depart-account-id';
export const GATE_ROLE_HEADER = 'x-depart-role';
export const GATE_USERNAME_HEADER = 'x-depart-username';
export const GATE_FRESH_HEADER = 'x-depart-gate-fresh';

const GATE_AUTH_SKEW_MS = 30_000;

const PUBLIC_PATHS = [
    /^\/manifest\.json$/,
    /^\/favicon\.ico$/,
    /^\/apple-touch-icon\.png$/,
    /^\/icons\/[\w.-]+\.(?:png|svg)$/,
];

export function isPublicPath(pathname) {
    const clean = String(pathname || '');
    return PUBLIC_PATHS.some(re => re.test(clean));
}

const IDENTITY_STRIP_HEADERS = new Set([
    'authorization',
    'x-test-user',
    GATE_USER_HEADER,
    GATE_ACCOUNT_ID_HEADER,
    GATE_ROLE_HEADER,
    GATE_USERNAME_HEADER,
    GATE_FRESH_HEADER,
    GATE_AUTH_HEADER,
]);

/** Strips all spoofable client identity and proxy headers while preserving `x-depart-account`. */
export function stripUntrustedProxyHeaders(headers) {
    for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (IDENTITY_STRIP_HEADERS.has(lower)
            || PROXY_HEADER_NAMES.has(lower)
            || PROXY_HEADER_PREFIXES.some(prefix => lower.startsWith(prefix))) {
            delete headers[key];
        }
    }
}

function canonicalPayload({ ts, method, originalUrl, accountId, handle, role, username, fresh = '' }) {
    const base = `v1\n${ts}\n${String(method || 'GET').toUpperCase()}\n${String(originalUrl || '/')}\n${accountId}\n${handle}\n${role}\n${username}`;
    return fresh === '1' ? `${base}\nfresh=1` : base;
}

export function signGateIdentity({
    secret,
    method = 'GET',
    originalUrl = '/',
    accountId = '',
    handle = '',
    role = 'anon',
    username = '',
    fresh = false,
    now = Date.now,
}) {
    if (!secret || (typeof secret !== 'string' && !Buffer.isBuffer(secret))) {
        throw new Error('Missing gateProxySecret for signing');
    }
    const ts = Math.trunc(now());
    const payload = canonicalPayload({
        ts,
        method,
        originalUrl,
        accountId: String(accountId || ''),
        handle: String(handle || ''),
        role: String(role || 'anon'),
        username: String(username || ''),
        fresh: fresh === true || fresh === '1' ? '1' : '',
    });
    const mac = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    return `v1.${ts}.${mac}`;
}

export function verifyGateIdentity({
    secret,
    header,
    method = 'GET',
    originalUrl = '/',
    accountId = '',
    handle = '',
    role = '',
    username = '',
    fresh = '',
    now = Date.now,
}) {
    if (!secret || typeof header !== 'string') return false;
    const parts = header.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const ts = Number(parts[1]);
    const mac = parts[2];
    if (!Number.isInteger(ts) || !/^[A-Za-z0-9_-]{32,64}$/.test(mac)) return false;
    if (Math.abs(now() - ts) > GATE_AUTH_SKEW_MS) return false;
    const freshFlag = fresh === '1' ? '1' : (fresh === '' ? '' : null);
    if (freshFlag === null) return false;
    const payload = canonicalPayload({
        ts,
        method,
        originalUrl,
        accountId: String(accountId || ''),
        handle: String(handle || ''),
        role: String(role || ''),
        username: String(username || ''),
        fresh: freshFlag,
    });
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const a = Buffer.from(mac, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Builds signed Gate -> Depart headers for an authenticated account or anonymous PUBLIC_PATHS asset. */
export function buildSignedGateHeaders({
    secret,
    method = 'GET',
    originalUrl = '/',
    account = null,
    fresh = false,
    now = Date.now,
}) {
    const accountId = account ? String(account.id || '') : '';
    const handle = account ? String(account.handle || '') : '';
    const role = account ? String(account.role || 'member') : 'anon';
    const username = account ? String(account.username || '') : '';
    const isFresh = Boolean(account && (fresh === true || fresh === '1'));
    return {
        [GATE_ACCOUNT_ID_HEADER]: accountId,
        [GATE_USER_HEADER]: handle,
        [GATE_ROLE_HEADER]: role,
        [GATE_USERNAME_HEADER]: username,
        ...(isFresh ? { [GATE_FRESH_HEADER]: '1' } : {}),
        [GATE_AUTH_HEADER]: signGateIdentity({
            secret,
            method,
            originalUrl,
            accountId,
            handle,
            role,
            username,
            fresh: isFresh,
            now,
        }),
    };
}
