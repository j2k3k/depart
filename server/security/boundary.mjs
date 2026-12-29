/**
 * Single source of truth for Depart & Gate HTTP trust-boundary primitives:
 * loopback detection, WHATWG URL Host/Origin validation, proxy-header sets,
 * client account header, and admin control-plane path classification.
 */
import { isLoopbackHost, isSameLoopbackEndpoint, sameLoopbackTarget } from '../../shared/lib/loopback.js';

export { isLoopbackHost, isSameLoopbackEndpoint, sameLoopbackTarget };

export const CLIENT_ACCOUNT_HEADER = 'x-depart-account';

export const PROXY_HEADER_NAMES = new Set([
    'forwarded',
    'via',
    'x-real-ip',
    'cf-connecting-ip',
]);

export const PROXY_HEADER_PREFIXES = Object.freeze([
    'x-forwarded-',
    'tailscale-user-',
]);

/** True iff a socket remoteAddress is strictly IPv4/IPv6 loopback. */
export function isLoopbackAddress(address) {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** Strips default port (`:443` for https:, `:80` for http:) from a trimmed lowercase host[:port]. */
export function normalizeHostPort(rawHost, protocol = '') {
    const clean = String(rawHost || '').trim().toLowerCase();
    if (!clean) return '';
    if (protocol === 'https:' && clean.endsWith(':443')) return clean.slice(0, -4);
    if (protocol === 'http:' && clean.endsWith(':80')) return clean.slice(0, -3);
    return clean;
}

/**
 * Strictly parses an HTTP `Host` header using WHATWG `URL`.
 * Rejects userinfo, whitespace, control characters, path/query/hash delimiters,
 * non-canonical IPv4/IPv6 spellings, empty ports, and out-of-range ports.
 *
 * Returns `{ host, hostname, bareHostname, port, raw }` or `null` if invalid.
 */
export function parseSafeHostHeader(rawHost, { protocol = 'http:' } = {}) {
    if (typeof rawHost !== 'string') return null;
    const raw = rawHost.trim().toLowerCase();
    if (!raw || /[\u0000-\u0020\u007f@/?#\\]/.test(raw)) return null;
    const proto = protocol === 'https:' ? 'https:' : 'http:';
    const normalized = normalizeHostPort(raw, proto);
    if (!normalized) return null;
    let url;
    try {
        url = new URL(`${proto}//${normalized}`);
    } catch {
        return null;
    }
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        return null;
    }
    if (url.host !== normalized) return null;
    if (url.port) {
        const portNum = Number(url.port);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    }
    const hostname = url.hostname.toLowerCase();
    if (!hostname) return null;
    const bareHostname = hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname;
    return {
        host: url.host,
        hostname,
        bareHostname,
        port: url.port,
        raw,
    };
}

function isAllowedHostEntry(hostname, allowedHosts) {
    if (!allowedHosts) return true;
    const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    const bracketed = hostname.startsWith('[') ? hostname : (hostname.includes(':') ? `[${hostname}]` : hostname);
    if (allowedHosts instanceof Set) {
        return allowedHosts.has(hostname) || allowedHosts.has(bare) || allowedHosts.has(bracketed);
    }
    if (Array.isArray(allowedHosts)) {
        return allowedHosts.includes(hostname) || allowedHosts.includes(bare) || allowedHosts.includes(bracketed);
    }
    return false;
}

/**
 * Shared CSRF / Origin / Sec-Fetch-Site validator for mutating requests.
 *
 * Returns `{ ok: true }` or `{ ok: false, reason, error }`.
 */
export function validateSameOrigin({
    method = 'POST',
    headers = {},
    host = '',
    allowedHosts = null,
    requireOrigin = false,
    requireHttps = false,
} = {}) {
    const upper = String(method || 'GET').toUpperCase();
    if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') {
        return { ok: true };
    }

    const fetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return { ok: false, reason: 'cross-site', error: 'Cross-site request blocked' };
    }

    const rawOrigin = typeof headers.origin === 'string' ? headers.origin.trim() : '';
    if (!rawOrigin) {
        if (requireOrigin) {
            return { ok: false, reason: 'missing-origin', error: 'Forbidden origin' };
        }
        return { ok: true };
    }

    let originUrl;
    try {
        originUrl = new URL(rawOrigin);
    } catch {
        return { ok: false, reason: 'invalid-origin', error: 'Forbidden origin' };
    }

    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
        return { ok: false, reason: 'protocol', error: 'Forbidden origin' };
    }
    if (requireHttps && originUrl.protocol !== 'https:') {
        return { ok: false, reason: 'protocol', error: 'Forbidden origin' };
    }

    const authority = rawOrigin.slice(originUrl.protocol.length + 2);
    if (
        originUrl.username
        || originUrl.password
        || originUrl.pathname !== '/'
        || originUrl.search
        || originUrl.hash
        || /[/?#@\s]/.test(authority)
    ) {
        return { ok: false, reason: 'invalid-origin', error: 'Forbidden origin' };
    }

    const originHost = originUrl.hostname.toLowerCase();
    if (allowedHosts && !isAllowedHostEntry(originHost, allowedHosts)) {
        return { ok: false, reason: 'host-mismatch', error: 'Forbidden origin' };
    }

    const targetHost = typeof host === 'string' ? host : (host?.raw || host?.host || String(headers.host || ''));
    const originHostPort = normalizeHostPort(originUrl.host, originUrl.protocol);
    const reqHostPort = normalizeHostPort(targetHost, originUrl.protocol);
    if (!reqHostPort || originHostPort !== reqHostPort) {
        return { ok: false, reason: 'host-mismatch', error: 'Forbidden origin' };
    }

    return { ok: true };
}

/** True iff `pathname` targets loopback-only control routes (`/api/shutdown`, `/api/_admin`, `/api/_admin/*`). */
export function isAdminControlPath(pathname) {
    const clean = String(pathname || '').trim().toLowerCase().replace(/\/+$/, '');
    return clean === '/api/shutdown' || clean === '/api/_admin' || clean.startsWith('/api/_admin/');
}

/** True iff request headers contain any reverse-proxy or Tailscale identity headers. */
export function hasUntrustedProxyHeaders(headers) {
    if (!headers || typeof headers !== 'object') return false;
    for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (PROXY_HEADER_NAMES.has(lower) || PROXY_HEADER_PREFIXES.some(prefix => lower.startsWith(prefix))) {
            return true;
        }
    }
    return false;
}

const TRUSTED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Validates that `rawUrl` is an HTTPS URL on default port (443) with no embedded credentials
 * whose hostname matches `policy`.
 *
 * `policy` may be a `Set<string>` of exact lowercase hostnames, or an object:
 *   `{ hosts?: Set<string> | string[], suffixes?: string[], label?: string }`
 * Returns the parsed WHATWG `URL`, or throws a descriptive Error.
 */
export function assertTrustedHttpsUrl(rawUrl, policy) {
    const isSet = policy instanceof Set;
    const label = (!isSet && policy && typeof policy === 'object' && typeof policy.label === 'string')
        ? policy.label.trim()
        : '';
    const prefix = label ? `${label[0].toUpperCase()}${label.slice(1)}` : 'Target';

    let url;
    try {
        url = new URL(String(rawUrl || ''));
    } catch {
        throw new Error(label ? `Invalid ${label} URL.` : 'Invalid URL.');
    }
    if (url.protocol !== 'https:') {
        throw new Error(`${prefix} URL must use HTTPS.`);
    }
    if (url.username || url.password || (url.port && url.port !== '443')) {
        throw new Error(`${prefix} URL has disallowed port or credentials.`);
    }
    const host = url.hostname.toLowerCase();
    if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
        throw new Error(label ? `Refusing untrusted host for ${label}: ${rawUrl}` : `Refusing untrusted host: ${rawUrl}`);
    }

    let trusted = false;
    if (isSet) {
        trusted = policy.has(host);
    } else if (policy && typeof policy === 'object') {
        const hosts = policy.hosts;
        if (hosts instanceof Set) {
            trusted = hosts.has(host);
        } else if (Array.isArray(hosts)) {
            trusted = hosts.some(h => String(h || '').toLowerCase() === host);
        }
        if (!trusted && Array.isArray(policy.suffixes)) {
            trusted = policy.suffixes.some((rawSuffix) => {
                const s = String(rawSuffix || '').toLowerCase();
                if (!s || s.includes('..')) return false;
                const dotSuffix = s.startsWith('.') ? s : `.${s}`;
                return dotSuffix.length > 1 && host.endsWith(dotSuffix) && host.length > dotSuffix.length;
            });
        }
    }

    if (!trusted) {
        throw new Error(label ? `Refusing untrusted host for ${label}: ${host}` : `Refusing untrusted host: ${host}`);
    }
    return url;
}

const CROSS_ORIGIN_STRIP_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'x-github-api-version',
    'x-api-key',
]);

function stripCrossOriginHeaders(headers) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
        if (!CROSS_ORIGIN_STRIP_HEADERS.has(k.toLowerCase())) out[k] = v;
    }
    return out;
}

/**
 * Fetches an HTTPS URL with manual redirect following strictly for `[301, 302, 303, 307, 308]`,
 * validating the initial URL and every redirect hop against `assertTrustedHttpsUrl(url, policy)`.
 * - Enforces one shared deadline across redirect hops (no N× amplification).
 * - Strips sensitive headers (`Authorization`, `Cookie`, API headers) whenever redirect changes origin.
 * - When `streaming: true`, the timeout guards headers/redirects only and is cleared before returning
 *   the body stream so large multi-GB downloads are not aborted mid-transfer.
 * - `onRedirect({ url, headers })` sees each trusted redirect before it is followed (some hosts publish
 *   a file's checksum only there).
 */
export async function fetchTrustedHttps(rawUrl, {
    policy,
    headers = {},
    timeoutMs = 20_000,
    maxRedirects = 6,
    streaming = false,
    signal = null,
    onRedirect = null,
    fetchImpl = globalThis.fetch,
} = {}) {
    let curUrlObj = assertTrustedHttpsUrl(rawUrl, policy);
    let url = curUrlObj.toString();
    let reqHeaders = { ...(headers || {}) };
    const limit = Number.isInteger(maxRedirects) && maxRedirects >= 0 ? maxRedirects : 6;
    const deadline = timeoutMs > 0 ? (Date.now() + timeoutMs) : 0;

    for (let hop = 0; hop <= limit; hop++) {
        if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
        const remainingMs = deadline ? Math.max(1, deadline - Date.now()) : 0;
        let hopCtl = null;
        let hopTimer = null;
        let hopSignal = signal || undefined;
        if (streaming && remainingMs > 0) {
            hopCtl = new AbortController();
            const onOuterAbort = () => hopCtl.abort(signal.reason);
            signal?.addEventListener?.('abort', onOuterAbort, { once: true });
            hopTimer = setTimeout(() => hopCtl.abort(new DOMException('Timeout', 'TimeoutError')), remainingMs);
            hopTimer.unref?.();
            hopSignal = hopCtl.signal;
            hopCtl._cleanup = () => {
                clearTimeout(hopTimer);
                signal?.removeEventListener?.('abort', onOuterAbort);
            };
        } else if (remainingMs > 0) {
            const tSig = AbortSignal.timeout(remainingMs);
            hopSignal = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, tSig]) : tSig;
        }

        let response;
        try {
            response = await fetchImpl(url, {
                method: 'GET',
                headers: reqHeaders,
                redirect: 'manual',
                ...(hopSignal ? { signal: hopSignal } : {}),
            });
        } finally {
            hopCtl?._cleanup?.();
        }

        if (TRUSTED_REDIRECT_STATUSES.has(response.status)) {
            const loc = response.headers?.get?.('location') || '';
            try { await response.body?.cancel?.(); } catch { /* ignore */ }
            if (!loc) {
                throw new Error(`Redirect response (${response.status}) missing Location header.`);
            }
            if (hop >= limit) {
                throw new Error('Too many redirects.');
            }
            let nextUrl;
            try {
                nextUrl = new URL(loc, url).toString();
            } catch {
                throw new Error('Invalid redirect Location header.');
            }
            const nextUrlObj = assertTrustedHttpsUrl(nextUrl, policy);
            onRedirect?.({ url: curUrlObj, headers: response.headers });
            if (nextUrlObj.origin !== curUrlObj.origin) {
                reqHeaders = stripCrossOriginHeaders(reqHeaders);
            }
            curUrlObj = nextUrlObj;
            url = nextUrlObj.toString();
            continue;
        }
        return { response, url, deadline };
    }
    throw new Error('Too many redirects.');
}
