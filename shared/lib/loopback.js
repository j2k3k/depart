/**
 * Single isomorphic source of truth for strict loopback URL validation,
 * loopback endpoint comparison, IPv6 host bracketing, and painter GPU unload policy.
 *
 * Shared by server (`platform.mjs`, `boundary.mjs`, `config.mjs`, `setup-probe.mjs`, `setup-config.mjs`, `relay/index.mjs`)
 * and browser (`web/js/help.js`). Zero Node-specific dependencies.
 */

const CANONICAL_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True when `host` is a strict canonical loopback address (no octal/decimal/expanded forms). */
export function isLoopbackHost(host) {
    const h = String(host || '').trim().toLowerCase();
    return CANONICAL_LOOPBACK_HOSTS.has(h);
}

/** Formats a hostname for URL insertion, bracketing bare IPv6 literals like `::1`. */
export function formatHostForUrl(host) {
    const clean = String(host || '127.0.0.1').trim();
    if (clean.includes(':') && !clean.startsWith('[')) return `[${clean}]`;
    return clean;
}

/**
 * Strictly parses and normalizes an `http(s)` loopback base URL, returning `''` for any
 * non-loopback host, non-canonical IP spelling (e.g. integer `2130706433`), userinfo,
 * backslash, control char, non-root path/query/hash, or out-of-range port (`1..65535`).
 */
export function parseLoopbackUrl(rawUrl, fallbackPort = 0) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    // Reject control chars, whitespace, backslashes, userinfo, query, and fragments.
    if (/[\u0000-\u0020\u007f\\@?#]/.test(trimmed)) return '';
    const hasScheme = /^https?:\/\//i.test(trimmed);
    const normalized = hasScheme ? trimmed : `http://${trimmed}`;
    try {
        const u = new URL(normalized);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
        if (u.username || u.password || u.search || u.hash) return '';
        if (u.pathname && u.pathname !== '/') return '';

        // Extract raw host[:port] BEFORE WHATWG IP canonicalization so integer/octal IPs fail closed.
        const afterScheme = normalized.slice(u.protocol.length + 2);
        const rawAuthority = afterScheme.replace(/\/+$/, '');
        if (!rawAuthority || rawAuthority.includes('/')) return '';

        let rawHost = rawAuthority;
        let explicitPortStr = '';
        if (rawAuthority.startsWith('[')) {
            const closeIdx = rawAuthority.indexOf(']');
            if (closeIdx < 0) return '';
            rawHost = rawAuthority.slice(0, closeIdx + 1);
            const rest = rawAuthority.slice(closeIdx + 1);
            if (rest) {
                if (!/^:\d+$/.test(rest)) return '';
                explicitPortStr = rest.slice(1);
            }
        } else {
            const colonIdx = rawAuthority.lastIndexOf(':');
            if (colonIdx >= 0 && rawAuthority.indexOf(':') === colonIdx) {
                const candidatePort = rawAuthority.slice(colonIdx + 1);
                if (!/^\d+$/.test(candidatePort)) return '';
                rawHost = rawAuthority.slice(0, colonIdx);
                explicitPortStr = candidatePort;
            }
        }

        if (!isLoopbackHost(rawHost) || !isLoopbackHost(u.hostname)) return '';

        let effectivePort = 0;
        if (explicitPortStr) {
            const parsedPort = Number(explicitPortStr);
            if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return '';
            effectivePort = parsedPort;
        } else if (fallbackPort) {
            const fb = Number(fallbackPort);
            if (!Number.isInteger(fb) || fb < 1 || fb > 65535) return '';
            effectivePort = fb;
        }
        const portPart = effectivePort ? `:${effectivePort}` : '';
        return `${u.protocol}//${formatHostForUrl(u.hostname)}${portPart}`;
    } catch {
        return '';
    }
}

/**
 * True iff both endpoints are canonical loopback addresses targeting the exact same valid port (`1..65535`).
 */
export function sameLoopbackTarget(aHost, aPort, bHost, bPort) {
    const pa = Number(aPort);
    const pb = Number(bPort);
    if (!Number.isInteger(pa) || !Number.isInteger(pb) || pa < 1 || pa > 65535 || pa !== pb) {
        return false;
    }
    return isLoopbackHost(aHost) && isLoopbackHost(bHost);
}

/**
 * True iff `endpoint` parses as a strict loopback URL targeting the same loopback port as `(host, port)`.
 */
export function isSameLoopbackEndpoint(endpoint, host, port, fallbackPort = 0) {
    const base = parseLoopbackUrl(endpoint, fallbackPort);
    if (!base) return false;
    try {
        const u = new URL(base);
        const epPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        return sameLoopbackTarget(u.hostname, epPort, host, port);
    } catch {
        return false;
    }
}

/**
 * Canonical GPU memory-safety policy for temporarily unloading KoboldCpp while painting:
 *  - `mflux` (Apple Silicon): always `true`.
 *  - External HTTP painters (`sd-webui` / `openai-images`) with `koboldcpp` LLM: `true`
 *    UNLESS the painter endpoint shares the exact same KoboldCpp host:port (built-in `--sdmodel`).
 *  - Non-KoboldCpp LLMs (`openai-compat`) or `none`: `false`.
 */
export function defaultPainterUnloadLlm({
    provider = 'none',
    endpoint = '',
    llmBackend = 'koboldcpp',
    kcppHost = '127.0.0.1',
    kcppPort = 5011,
} = {}) {
    if (llmBackend !== 'koboldcpp') return false;
    if (provider === 'mflux') return true;
    if (provider !== 'sd-webui' && provider !== 'openai-images') return false;
    const fallbackPort = provider === 'openai-images' ? 8080 : 7860;
    return !isSameLoopbackEndpoint(endpoint, kcppHost, kcppPort, fallbackPort);
}
