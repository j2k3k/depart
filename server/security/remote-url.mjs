/**
 * SSRF-hardened URL parser, 128-bit IPv6/IPv4 CIDR classifier, config-only
 * `privateHosts` allowlist, and Node >=20 pinned `http`/`https` Agent transport
 * for optional Remote LLM API endpoints.
 *
 * Security invariants:
 *   - Public endpoints strictly require `https:` (port 443 or >=1024) and 100% public unicast DNS records.
 *   - Opt-in `privateHosts` (config/env-only, never HTTP-writable) allow exact `host:port` (or bare `host`
 *     for `https:` 443). `http:` is permitted ONLY when exact `host:port` matches AND 100% of resolved IPs
 *     fall in RFC1918, Tailscale CGNAT (`100.64/10` minus Alibaba IMDS), or IPv6 ULA (`fc00::/7` minus AWS IMDS).
 *   - Loopback (`127/8`, `::1`, `0/8`, `::`), cloud metadata (`169.254/16`, `fe80::/10`, `fd00:ec2::254/128`,
 *     and Alibaba Cloud IMDS inside `100.64/10`), multicast, reserved, and transition ranges are PERMANENTLY blocked.
 *   - Dedicated per-engine `http.Agent`/`https.Agent` with custom Node >=20 `lookup` (`opts.all` + single)
 *     and connect-time `socket.remoteAddress` re-check eliminates DNS-rebinding TOCTOU and proxy hijacking.
 *   - RFC 6066 IP-literal SNI fix: `servername` is omitted when `bareHost` is an IP literal.
 *   - Any `3xx` redirect fails closed immediately (zero credential resend).
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { formatHostForUrl, isLoopbackHost } from '../../shared/lib/loopback.js';

const MAX_U128 = (1n << 128n) - 1n;

/* ------------------------------------------------------------------ */
/* IPv4 & IPv6 128-bit BigInt Classification                          */
/* ------------------------------------------------------------------ */

function parseStrictIpv4Uint32(ip) {
    const s = String(ip || '').trim();
    const parts = s.split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

function classifyIpv4Uint32(n) {
    const a = (n >>> 24) & 0xff;
    const b = (n >>> 16) & 0xff;
    const c = (n >>> 8) & 0xff;
    const d = n & 0xff;

    // Non-overridable blocked ranges:
    if (a === 0) return 'blocked';                                   // 0.0.0.0/8 (this network)
    if (a === 127) return 'blocked';                                 // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return 'blocked';                    // 169.254.0.0/16 (link-local & cloud IMDS)
    if (a === 100 && b === 100 && c === 100 && d === 200) return 'blocked'; // Alibaba Cloud IMDS inside CGNAT
    if (a === 192 && b === 0 && c === 0) return 'blocked';           // 192.0.0.0/24 (IETF protocol assignments)
    if (a === 192 && b === 0 && c === 2) return 'blocked';           // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 88 && c === 99) return 'blocked';         // 192.88.99.0/24 (deprecated 6to4 anycast)
    if (a === 198 && (b === 18 || b === 19)) return 'blocked';       // 198.18.0.0/15 (benchmarking)
    if (a === 198 && b === 51 && c === 100) return 'blocked';        // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return 'blocked';         // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return 'blocked';                                  // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved

    // Opt-in private LAN / Tailscale ranges:
    if (a === 10) return 'private';                                  // 10.0.0.0/8 (RFC1918)
    if (a === 172 && b >= 16 && b <= 31) return 'private';           // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 168) return 'private';                    // 192.168.0.0/16 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return 'private';          // 100.64/10 (RFC 6598 CGNAT / Tailscale)

    return 'public';
}

function parseIpv6BigInt(rawIp) {
    let s = String(rawIp || '').trim().toLowerCase();
    if (!s || s.includes('%')) return null; // Reject IPv6 zone/scope IDs
    if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
    if (!s || s.includes('%') || s.includes(':::')) return null;

    // Handle optional dotted-quad IPv4 tail (e.g. ::ffff:127.0.0.1)
    const lastColon = s.lastIndexOf(':');
    if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
        const v4 = parseStrictIpv4Uint32(s.slice(lastColon + 1));
        if (v4 === null) return null;
        const hi = ((v4 >>> 16) & 0xffff).toString(16);
        const lo = (v4 & 0xffff).toString(16);
        s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = s.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

    let groups;
    if (halves.length === 1) {
        if (left.length !== 8) return null;
        groups = left;
    } else {
        const missing = 8 - (left.length + right.length);
        if (missing < 1) return null;
        groups = [...left, ...Array(missing).fill('0'), ...right];
    }
    if (groups.length !== 8) return null;

    let out = 0n;
    for (const g of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out = (out << 16n) | BigInt(parseInt(g, 16));
    }
    return out;
}

function inIpv6Cidr(addr, prefix, prefixBits) {
    const shift = BigInt(128 - prefixBits);
    const mask = (MAX_U128 >> shift) << shift;
    return (addr & mask) === (prefix & mask);
}

const IPV6_AWS_IMDS = parseIpv6BigInt('fd00:ec2::254');
const IPV6_ULA_PREFIX = parseIpv6BigInt('fc00::');
const IPV6_LINK_LOCAL = parseIpv6BigInt('fe80::');
const IPV6_SITE_LOCAL = parseIpv6BigInt('fec0::');
const IPV6_MULTICAST = parseIpv6BigInt('ff00::');
const IPV6_NAT64_WK = parseIpv6BigInt('64:ff9b::');
const IPV6_NAT64_LOCAL = parseIpv6BigInt('64:ff9b:1::');
const IPV6_DISCARD = parseIpv6BigInt('100::');
const IPV6_TEREDO = parseIpv6BigInt('2001::');
const IPV6_IETF_PROTO = parseIpv6BigInt('2001::');
const IPV6_DOC = parseIpv6BigInt('2001:db8::');
const IPV6_DOC_RFC9637 = parseIpv6BigInt('3fff::');
const IPV6_6TO4 = parseIpv6BigInt('2002::');
const IPV6_GLOBAL = parseIpv6BigInt('2000::');

function canonicalIpKey(rawIp) {
    const s = String(rawIp || '').trim();
    if (!s || s.includes('%')) return '';
    const bare = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
    const v4 = parseStrictIpv4Uint32(bare);
    if (v4 !== null) return `v4:${v4}`;
    const v6 = parseIpv6BigInt(bare);
    if (v6 === null) return '';
    if ((v6 >> 32n) === 0xffffn) return `v4:${Number(v6 & 0xffffffffn)}`;
    return `v6:${v6.toString(16)}`;
}

/**
 * Classifies an IPv4 or IPv6 literal into `'public'`, `'private'`, or `'blocked'`.
 * Any unparseable string fails closed as `'blocked'`.
 */
export function classifyIpAddress(rawIp) {
    const s = String(rawIp || '').trim();
    if (!s || s.includes('%')) return 'blocked';
    const bare = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;

    const v4 = parseStrictIpv4Uint32(bare);
    if (v4 !== null) return classifyIpv4Uint32(v4);

    const v6 = parseIpv6BigInt(bare);
    if (v6 === null) return 'blocked';

    // IPv4-mapped IPv6 (::ffff:0:0/96) — catches BOTH ::ffff:127.0.0.1 and WHATWG hex ::ffff:7f00:1
    if ((v6 >> 32n) === 0xffffn) {
        return classifyIpv4Uint32(Number(v6 & 0xffffffffn));
    }
    // IPv4-compatible / unspecified / loopback (::/96 includes :: and ::1)
    if (v6 <= 0xffffffffn) return 'blocked';

    // Non-overridable blocked IPv6 ranges:
    if (v6 === IPV6_AWS_IMDS) return 'blocked';                      // fd00:ec2::254 (AWS IPv6 IMDS inside ULA)
    if (inIpv6Cidr(v6, IPV6_LINK_LOCAL, 10)) return 'blocked';       // fe80::/10
    if (inIpv6Cidr(v6, IPV6_SITE_LOCAL, 10)) return 'blocked';       // fec0::/10
    if (inIpv6Cidr(v6, IPV6_MULTICAST, 8)) return 'blocked';         // ff00::/8
    if (inIpv6Cidr(v6, IPV6_NAT64_WK, 96)) return 'blocked';         // 64:ff9b::/96
    if (inIpv6Cidr(v6, IPV6_NAT64_LOCAL, 48)) return 'blocked';      // 64:ff9b:1::/48
    if (inIpv6Cidr(v6, IPV6_DISCARD, 64)) return 'blocked';          // 100::/64
    if (inIpv6Cidr(v6, IPV6_TEREDO, 32)) return 'blocked';           // 2001::/32
    if (inIpv6Cidr(v6, IPV6_IETF_PROTO, 23)) return 'blocked';       // 2001::/23 (IETF protocol assignments / ORCHID / benchmarking)
    if (inIpv6Cidr(v6, IPV6_DOC, 32)) return 'blocked';              // 2001:db8::/32
    if (inIpv6Cidr(v6, IPV6_DOC_RFC9637, 20)) return 'blocked';      // 3fff::/20 (RFC 9637 documentation)
    if (inIpv6Cidr(v6, IPV6_6TO4, 16)) return 'blocked';             // 2002::/16

    // Opt-in private ULA (fc00::/7, includes Tailscale IPv6 fd7a:115c:a1e0::/48)
    if (inIpv6Cidr(v6, IPV6_ULA_PREFIX, 7)) return 'private';

    // Fail-closed: only standard Global Unicast (2000::/3) is public
    if (inIpv6Cidr(v6, IPV6_GLOBAL, 3)) return 'public';

    return 'blocked';
}

/* ------------------------------------------------------------------ */
/* Authority / Non-Canonical IPv4 Rejection & privateHosts Allowlist  */
/* ------------------------------------------------------------------ */

function isNonCanonicalIpv4Like(rawHost) {
    const h = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!h || h.startsWith('[') || h.includes(':')) return false;
    // Pure integer (e.g. 2130706433) or hex integer (0x7f000001)
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
    // Dotted numeric labels (e.g. 127.1, 0177.0.0.1, 0x7f.0.0.1)
    const parts = h.split('.');
    if (parts.length >= 2 && parts.length <= 4 && parts.every(p => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
        return parseStrictIpv4Uint32(h) === null;
    }
    return false;
}

function splitRawAuthority(rawAuthority) {
    const auth = String(rawAuthority || '').trim().toLowerCase();
    // Strictly reject control chars, whitespace, non-ASCII (fullwidth IDNA tricks), and authority delimiters.
    if (!auth || /[^\x21-\x7e]|[@/?#\\*%]/u.test(auth)) return null;
    if (auth.startsWith('[')) {
        const closeIdx = auth.indexOf(']');
        if (closeIdx < 0) return null;
        const rawHost = auth.slice(0, closeIdx + 1);
        const rest = auth.slice(closeIdx + 1);
        let explicitPort = null;
        if (rest) {
            if (!/^:\d+$/.test(rest)) return null;
            const n = Number(rest.slice(1));
            if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
            explicitPort = n;
        }
        return { rawHost, bareHost: rawHost.slice(1, -1), explicitPort };
    }
    const firstColon = auth.indexOf(':');
    const lastColon = auth.lastIndexOf(':');
    if (firstColon !== lastColon) return null; // unbracketed IPv6 not allowed in URL authority
    let rawHost = auth;
    let explicitPort = null;
    if (firstColon >= 0) {
        const portStr = auth.slice(firstColon + 1);
        if (!/^\d+$/.test(portStr)) return null;
        const n = Number(portStr);
        if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
        rawHost = auth.slice(0, firstColon);
        explicitPort = n;
    }
    if (!rawHost || rawHost.startsWith('.') || rawHost.endsWith('.') || rawHost.includes('..')) return null;
    return { rawHost, bareHost: rawHost, explicitPort };
}

/**
 * Parses and canonicalizes one `api.privateHosts` entry.
 * Accepts exact `host:port` (for http/https) or bare `host` (https port 443 only).
 * Rejects wildcards, CIDRs, schemes, userinfo, paths, loopback, and permanently blocked IPs.
 */
export function parsePrivateHostEntry(raw) {
    const trimmed = String(raw || '').trim().toLowerCase();
    if (!trimmed || trimmed.includes('://') || /[\u0000-\u0020\u007f@/?#\\*%]/u.test(trimmed)) return null;
    const split = splitRawAuthority(trimmed);
    if (!split) return null;
    if (isNonCanonicalIpv4Like(split.bareHost)) return null;
    if (isLoopbackHost(split.bareHost) || split.bareHost.endsWith('.localhost')) return null;

    let parsedUrl;
    try {
        const hostPart = split.explicitPort ? `${formatHostForUrl(split.bareHost)}:${split.explicitPort}` : formatHostForUrl(split.bareHost);
        parsedUrl = new URL(`https://${hostPart}`);
    } catch {
        return null;
    }
    const bareHost = parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
        ? parsedUrl.hostname.slice(1, -1).toLowerCase()
        : parsedUrl.hostname.toLowerCase();
    if (!bareHost || bareHost.startsWith('.') || bareHost.endsWith('.') || isLoopbackHost(bareHost) || bareHost.endsWith('.localhost')) return null;

    if (net.isIP(bareHost)) {
        if (net.isIP(bareHost) === 4 && split.bareHost !== bareHost) return null;
        if (classifyIpAddress(bareHost) === 'blocked') return null;
    }

    const formattedHost = formatHostForUrl(bareHost);
    const key = split.explicitPort ? `${formattedHost}:${split.explicitPort}` : formattedHost;
    return {
        key,
        host: formattedHost,
        bareHost,
        port: split.explicitPort,
        explicitPort: split.explicitPort !== null,
    };
}

export function normalizePrivateHosts(rawList) {
    const items = Array.isArray(rawList)
        ? rawList
        : (typeof rawList === 'string' && rawList.trim() ? rawList.split(',') : []);
    const out = [];
    const seen = new Set();
    for (const item of items) {
        const entry = parsePrivateHostEntry(item);
        if (!entry || seen.has(entry.key)) continue;
        seen.add(entry.key);
        out.push(entry.key);
    }
    return out;
}

function matchPrivateHosts(bareHost, port, protocol, privateHosts) {
    const normalized = normalizePrivateHosts(privateHosts);
    if (!normalized.length) return { matched: false, allowHttp: false, matchedEntry: '' };
    const formattedHost = formatHostForUrl(bareHost);
    const exactHostPort = `${formattedHost}:${port}`;
    for (const raw of normalized) {
        const entry = parsePrivateHostEntry(raw);
        if (!entry) continue;
        if (entry.explicitPort && entry.key === exactHostPort) {
            return { matched: true, allowHttp: true, matchedEntry: entry.key };
        }
        if (!entry.explicitPort && protocol === 'https:' && port === 443 && entry.bareHost === bareHost) {
            return { matched: true, allowHttp: false, matchedEntry: entry.key };
        }
    }
    return { matched: false, allowHttp: false, matchedEntry: '' };
}

/* ------------------------------------------------------------------ */
/* Remote API Base URL Parser                                         */
/* ------------------------------------------------------------------ */

function stripEndpointSuffix(pathname) {
    let p = String(pathname || '').replace(/\/+$/, '');
    p = p.replace(/\/chat\/completions$/i, '');
    p = p.replace(/\/messages$/i, '');
    return p.replace(/\/+$/, '');
}

/**
 * Strictly parses and policy-checks a Remote API base URL.
 *
 * Returns `{ ok: true, baseUrl, origin, protocol, hostname, bareHost, port, hostPort, basePath, isPrivateEndpoint, allowHttpPrivate }`
 * or `{ ok: false, code, error, suggestedHostPort? }`.
 */
export function parseRemoteApiBaseUrl(rawUrl, { privateHosts = [] } = {}) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
        return { ok: false, code: 'invalid_url', error: 'Enter a Remote API base URL.' };
    }
    if (/[\u0000-\u0020\u007f\\@?#]/u.test(trimmed)) {
        return { ok: false, code: 'invalid_url', error: 'Remote API URL cannot contain credentials, whitespace, query parameters, or fragments.' };
    }
    if (!/^https?:\/\//i.test(trimmed)) {
        return { ok: false, code: 'https_required', error: 'Remote API URL must start with https:// (or an allowlisted private http:// host:port).' };
    }

    let u;
    try {
        u = new URL(trimmed);
    } catch {
        return { ok: false, code: 'invalid_url', error: 'Remote API URL is not a valid URL.' };
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        return { ok: false, code: 'https_required', error: 'Remote API URL must use https://.' };
    }
    if (u.username || u.password || u.search || u.hash) {
        return { ok: false, code: 'invalid_url', error: 'Remote API URL cannot contain credentials, query strings, or fragments.' };
    }

    // Extract raw authority before WHATWG normalization to catch non-canonical IPv4 spellings.
    const afterScheme = trimmed.slice(u.protocol.length + 2);
    const slashIdx = afterScheme.indexOf('/');
    const rawAuthority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
    const split = splitRawAuthority(rawAuthority);
    if (!split || isNonCanonicalIpv4Like(split.bareHost)) {
        return { ok: false, code: 'invalid_url', error: 'Remote API host is invalid or uses a non-canonical IP format.' };
    }

    const bareHost = u.hostname.startsWith('[') && u.hostname.endsWith(']')
        ? u.hostname.slice(1, -1).toLowerCase()
        : u.hostname.toLowerCase();
    if (!bareHost || bareHost.startsWith('.') || bareHost.endsWith('.')) {
        return { ok: false, code: 'invalid_url', error: 'Remote API URL has an invalid hostname.' };
    }
    if (net.isIP(bareHost) === 4 && split.bareHost !== bareHost) {
        return { ok: false, code: 'invalid_url', error: 'Remote API host uses a non-canonical IPv4 format.' };
    }

    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, code: 'invalid_url', error: 'Remote API port must be between 1 and 65535.' };
    }

    // Always block loopback and permanently blocked IP literals regardless of privateHosts.
    if (isLoopbackHost(bareHost) || bareHost.endsWith('.localhost')) {
        return {
            ok: false,
            code: 'loopback_blocked',
            error: 'Loopback addresses belong in Local AI (OpenAI-compatible), not Remote API.',
        };
    }

    const ipFamily = net.isIP(bareHost);
    const ipClass = ipFamily ? classifyIpAddress(bareHost) : null;
    if (ipClass === 'blocked') {
        return {
            ok: false,
            code: 'remote_blocked',
            error: 'This network address is permanently blocked for security.',
        };
    }

    const hostFormatted = formatHostForUrl(bareHost);
    const hostPort = `${hostFormatted}:${port}`;
    const priv = matchPrivateHosts(bareHost, port, u.protocol, privateHosts);

    if (u.protocol === 'http:') {
        if (!priv.matched || !priv.allowHttp) {
            // Only offer privateHosts snippet when host is a private IP or hostname (never public IP literal).
            const suggest = ipClass === 'public' ? '' : hostPort;
            return {
                ok: false,
                code: suggest ? 'private_host_not_allowed' : 'https_required',
                suggestedHostPort: suggest,
                error: suggest
                    ? `Plain http:// is only allowed for explicitly allowlisted private LAN/Tailscale servers. Add "${suggest}" to api.privateHosts in config.local.json to opt in.`
                    : 'Remote API endpoints on the public internet must use https://.',
            };
        }
        if (ipClass === 'public') {
            return {
                ok: false,
                code: 'https_required',
                error: 'Plain http:// is never allowed for public internet IP addresses; use https://.',
            };
        }
    } else {
        // https:
        if (!priv.matched) {
            if (ipClass === 'private') {
                return {
                    ok: false,
                    code: 'private_host_not_allowed',
                    suggestedHostPort: hostPort,
                    error: `Private network address "${hostPort}" is blocked by default. Add "${hostPort}" to api.privateHosts in config.local.json to opt in.`,
                };
            }
            if (port !== 443 && port < 1024) {
                return {
                    ok: false,
                    code: 'remote_blocked',
                    error: 'Public Remote API endpoints must use port 443 or a non-privileged port (>= 1024).',
                };
            }
        }
    }

    const basePath = stripEndpointSuffix(u.pathname);
    const isDefaultPort = (u.protocol === 'https:' && port === 443) || (u.protocol === 'http:' && port === 80);
    const origin = `${u.protocol}//${hostFormatted}${isDefaultPort ? '' : `:${port}`}`;
    const baseUrl = `${origin}${basePath}`;

    return {
        ok: true,
        baseUrl,
        origin,
        protocol: u.protocol,
        hostname: hostFormatted,
        bareHost,
        port,
        hostPort,
        basePath,
        isPrivateEndpoint: priv.matched,
        allowHttpPrivate: priv.matched && priv.allowHttp && u.protocol === 'http:',
    };
}

/* ------------------------------------------------------------------ */
/* DNS Resolution + Policy Enforcement + Pinned Node >=20 Agent       */
/* ------------------------------------------------------------------ */

export async function resolveAndValidateEndpoint(parsed, { lookupImpl = null } = {}) {
    if (!parsed?.ok) {
        return { ok: false, code: parsed?.code || 'invalid_url', error: parsed?.error || 'Invalid Remote API URL.' };
    }
    const ipFamily = net.isIP(parsed.bareHost);
    let records;
    if (ipFamily) {
        records = [{ address: parsed.bareHost, family: ipFamily }];
    } else {
        try {
            const fn = typeof lookupImpl === 'function'
                ? lookupImpl
                : (host, opts) => dns.promises.lookup(host, opts);
            const raw = await fn(parsed.bareHost, { all: true, verbatim: true });
            records = Array.isArray(raw) ? raw : (raw?.address ? [raw] : []);
        } catch {
            return { ok: false, code: 'remote_unreachable', error: `Could not resolve host "${parsed.bareHost}".` };
        }
    }

    if (!records.length) {
        return { ok: false, code: 'remote_unreachable', error: `Host "${parsed.bareHost}" returned no DNS addresses.` };
    }

    let sawPrivate = false;
    let sawPublic = false;
    for (const rec of records) {
        const cls = classifyIpAddress(rec?.address);
        if (cls === 'blocked') {
            return {
                ok: false,
                code: 'remote_blocked',
                error: `Blocked network address resolved for "${parsed.bareHost}".`,
            };
        }
        if (cls === 'private') sawPrivate = true;
        if (cls === 'public') sawPublic = true;
    }

    if (sawPrivate && !parsed.isPrivateEndpoint) {
        return {
            ok: false,
            code: 'private_host_not_allowed',
            suggestedHostPort: parsed.hostPort,
            error: `Host "${parsed.bareHost}" resolved to a private network address. Add "${parsed.hostPort}" to api.privateHosts in config.local.json to opt in.`,
        };
    }

    if (parsed.protocol === 'http:' && sawPublic) {
        return {
            ok: false,
            code: 'https_required',
            error: `Plain http:// is only allowed when "${parsed.bareHost}" resolves exclusively to private LAN/Tailscale addresses.`,
        };
    }

    return {
        ok: true,
        records: records.map(r => ({ address: r.address, family: r.family || net.isIP(r.address) })),
        isPrivateResolved: sawPrivate,
    };
}

function makePinnedLookup(validatedRecords) {
    return function pinnedLookup(_hostname, options, callback) {
        let cb = callback;
        let opts = options;
        if (typeof options === 'function') {
            cb = options;
            opts = {};
        }
        const wantAll = Boolean(opts && opts.all);
        const requestedFamily = opts && (opts.family === 4 || opts.family === 6) ? opts.family : 0;
        const filtered = requestedFamily
            ? validatedRecords.filter(r => r.family === requestedFamily)
            : validatedRecords;
        if (!filtered.length) {
            const err = new Error('No permitted IP address matched requested address family.');
            err.code = 'ENOTFOUND';
            process.nextTick(() => cb(err));
            return;
        }
        if (wantAll) {
            const list = filtered.map(r => ({ address: r.address, family: r.family }));
            process.nextTick(() => cb(null, list));
            return;
        }
        const first = filtered[0];
        process.nextTick(() => cb(null, first.address, first.family));
    };
}

/**
 * Creates a dedicated per-engine pinned `http`/`https` transport that enforces
 * SSRF validation on every connection, supports Node >=20 `autoSelectFamily`,
 * omits IP-literal SNI (RFC 6066), and aborts immediately on any `3xx` redirect.
 */
export function createPinnedRemoteTransport({ parsed, lookupImpl = null } = {}) {
    const isHttps = parsed.protocol === 'https:';
    const AgentCtor = isHttps ? https.Agent : http.Agent;
    const agent = new AgentCtor({
        keepAlive: true,
        maxSockets: 8,
        ...(isHttps ? { rejectUnauthorized: true } : {}),
    });
    let destroyed = false;

    async function resolveBounded(timeoutMs, signal) {
        if (destroyed) {
            const err = new Error('Remote API transport closed.');
            err.code = 'ABORT_ERR';
            err.name = 'AbortError';
            throw err;
        }
        if (signal?.aborted) {
            const ae = new Error('Request aborted');
            ae.name = 'AbortError';
            ae.code = 'ABORT_ERR';
            throw ae;
        }
        let timer = null;
        let onAbort = null;
        const racers = [resolveAndValidateEndpoint(parsed, { lookupImpl })];
        if (timeoutMs > 0) {
            racers.push(new Promise((_, rej) => {
                timer = setTimeout(() => {
                    const err = new Error('Timed out resolving Remote API host.');
                    err.code = 'remote_timeout';
                    rej(err);
                }, timeoutMs);
                timer.unref?.();
            }));
        }
        if (signal) {
            racers.push(new Promise((_, rej) => {
                onAbort = () => {
                    const ae = new Error('Request aborted');
                    ae.name = 'AbortError';
                    ae.code = 'ABORT_ERR';
                    rej(ae);
                };
                signal.addEventListener('abort', onAbort, { once: true });
            }));
        }
        try {
            return await Promise.race(racers);
        } finally {
            if (timer) clearTimeout(timer);
            if (onAbort) signal?.removeEventListener?.('abort', onAbort);
        }
    }

    async function openRequest({
        subPath = '',
        method = 'GET',
        headers = {},
        body = null,
        signal = null,
        connectTimeoutMs = 15000,
        idleTimeoutMs = 90000,
    } = {}) {
        const resolved = await resolveBounded(connectTimeoutMs, signal);
        if (destroyed) {
            const ae = new Error('Remote API transport closed.');
            ae.name = 'AbortError';
            ae.code = 'ABORT_ERR';
            throw ae;
        }
        if (signal?.aborted) {
            const ae = new Error('Request aborted');
            ae.name = 'AbortError';
            ae.code = 'ABORT_ERR';
            throw ae;
        }
        if (!resolved.ok) {
            const err = new Error(resolved.error);
            err.code = resolved.code;
            err.suggestedHostPort = resolved.suggestedHostPort || '';
            throw err;
        }

        const cleanSub = subPath ? (subPath.startsWith('/') ? subPath : `/${subPath}`) : '';
        const fullPath = `${parsed.basePath}${cleanSub}` || '/';
        const pinnedLookup = makePinnedLookup(resolved.records);
        const allowedIpKeys = new Set(resolved.records.map(r => canonicalIpKey(r.address)).filter(Boolean));
        const mod = isHttps ? https : http;
        const isIpLiteral = net.isIP(parsed.bareHost) !== 0;

        const reqOpts = {
            protocol: parsed.protocol,
            hostname: parsed.bareHost,
            port: parsed.port,
            path: fullPath,
            method,
            headers: { ...headers },
            agent,
            lookup: pinnedLookup,
            ...(isHttps ? { rejectUnauthorized: true, servername: isIpLiteral ? undefined : parsed.bareHost } : {}),
        };

        return new Promise((resolve, reject) => {
            let settled = false;
            let req = null;
            let connectTimer = null;
            let headerTimer = null;
            let aborted = false;

            const clearConnectTimer = () => {
                if (connectTimer) {
                    clearTimeout(connectTimer);
                    connectTimer = null;
                }
            };
            const clearTimers = () => {
                clearConnectTimer();
                if (headerTimer) {
                    clearTimeout(headerTimer);
                    headerTimer = null;
                }
            };

            const armHeaderTimer = () => {
                clearConnectTimer();
                if (headerTimer || settled || !(idleTimeoutMs > 0)) return;
                headerTimer = setTimeout(() => {
                    const err = new Error('Remote API timed out waiting for response.');
                    err.code = 'remote_timeout';
                    try { req?.destroy(err); } catch { /* ignore */ }
                    fail(err);
                }, idleTimeoutMs);
                headerTimer.unref?.();
            };

            const fail = (err) => {
                if (settled) return;
                settled = true;
                clearTimers();
                signal?.removeEventListener?.('abort', onAbort);
                reject(err);
            };

            const onAbort = () => {
                aborted = true;
                const err = new Error('Request aborted');
                err.name = 'AbortError';
                err.code = 'ABORT_ERR';
                try { req?.destroy(err); } catch { /* ignore */ }
                fail(err);
            };

            if (destroyed || signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener?.('abort', onAbort, { once: true });

            try {
                req = mod.request(reqOpts, (res) => {
                    clearTimers();
                    const status = Number(res.statusCode || 0);
                    // Fail closed on ANY 3xx redirect so Authorization / x-api-key can never leak.
                    if (status >= 300 && status < 400) {
                        res.on('error', () => {});
                        res.destroy();
                        const err = new Error('Remote API endpoint returned a redirect, which is blocked to protect your API key.');
                        err.code = 'remote_blocked';
                        err.status = 502;
                        fail(err);
                        return;
                    }
                    if (settled || destroyed || signal?.aborted) {
                        res.on('error', () => {});
                        res.destroy();
                        if (!settled) {
                            const ae = new Error('Request aborted');
                            ae.name = 'AbortError';
                            ae.code = 'ABORT_ERR';
                            fail(ae);
                        }
                        return;
                    }
                    settled = true;
                    signal?.removeEventListener?.('abort', onAbort);

                    // Capture any error emitted before the async caller attaches its own listener
                    // so Node never crashes with an unhandled 'error' event in the microtask gap.
                    let earlyError = null;
                    const onEarlyError = (err) => {
                        if (!earlyError) earlyError = err;
                    };
                    res.on('error', onEarlyError);
                    res._departTakeError = () => {
                        res.off('error', onEarlyError);
                        const err = earlyError;
                        earlyError = null;
                        return err;
                    };

                    // Attach post-connect idle timeout & abort propagation to the response stream.
                    if (idleTimeoutMs > 0) {
                        res.setTimeout(idleTimeoutMs, () => {
                            const err = new Error('Remote API stream timed out.');
                            err.code = 'remote_timeout';
                            res.destroy(err);
                        });
                    }
                    if (signal) {
                        const onResAbort = () => {
                            const err = new Error('Request aborted');
                            err.name = 'AbortError';
                            err.code = 'ABORT_ERR';
                            try { res.destroy(err); } catch { /* ignore */ }
                            try { req.destroy(err); } catch { /* ignore */ }
                        };
                        signal.addEventListener('abort', onResAbort, { once: true });
                        res.once('close', () => signal.removeEventListener('abort', onResAbort));
                    }
                    resolve({ req, res, status, headers: res.headers });
                });
            } catch (err) {
                fail(err);
                return;
            }

            // Belt-and-suspenders: re-verify socket.remoteAddress AND current DNS set on connect/reuse,
            // and transition from connectTimeoutMs -> idleTimeoutMs once the transport handshake finishes.
            req.on('socket', (socket) => {
                const verifySocketIp = () => {
                    const remoteIp = socket.remoteAddress;
                    if (!remoteIp) return false;
                    const cls = classifyIpAddress(remoteIp);
                    const key = canonicalIpKey(remoteIp);
                    const bad = cls === 'blocked'
                        || (cls === 'private' && !parsed.isPrivateEndpoint)
                        || (parsed.protocol === 'http:' && cls === 'public')
                        || (allowedIpKeys.size > 0 && (!key || !allowedIpKeys.has(key)));
                    if (bad) {
                        const err = new Error('Blocked remote socket address.');
                        err.code = 'remote_blocked';
                        socket.destroy(err);
                        fail(err);
                        return false;
                    }
                    return true;
                };
                const onConnected = () => {
                    if (verifySocketIp()) armHeaderTimer();
                };
                const readyEvent = isHttps ? 'secureConnect' : 'connect';
                if (socket.remoteAddress && (!isHttps || socket.authorized !== undefined)) {
                    onConnected();
                } else {
                    socket.once(readyEvent, onConnected);
                    const cleanupSocketListener = () => socket.off(readyEvent, onConnected);
                    req.once('close', cleanupSocketListener);
                    req.once('error', cleanupSocketListener);
                }
            });

            if (connectTimeoutMs > 0) {
                connectTimer = setTimeout(() => {
                    const err = new Error('Timed out connecting to Remote API.');
                    err.code = 'remote_timeout';
                    try { req.destroy(err); } catch { /* ignore */ }
                    fail(err);
                }, connectTimeoutMs);
                connectTimer.unref?.();
            }

            req.on('error', (err) => {
                if (aborted || err?.name === 'AbortError') {
                    const ae = new Error('Request aborted');
                    ae.name = 'AbortError';
                    ae.code = 'ABORT_ERR';
                    fail(ae);
                    return;
                }
                fail(err);
            });

            if (body !== null && body !== undefined) {
                req.write(body);
            }
            req.end();
        });
    }

    function destroy() {
        destroyed = true;
        try { agent.destroy(); } catch { /* ignore */ }
    }

    return { openRequest, destroy, parsed };
}
