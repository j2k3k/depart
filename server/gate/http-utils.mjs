/**
 * Depart Gate: Shared HTTP parsing, safe path/host canonicalization, cookie, and response helpers.
 */
import { MEMORY_PICTURE_PREFIX } from '../../shared/lib/constants.js';
import { parseSafeHostHeader } from '../security/boundary.mjs';
import { GATE_PAGE_CSP, renderPage } from './assets.mjs';

export { randomId, safeEqual, sha256hex } from './crypto-utils.mjs';

export const COOKIE = '__Host-depart_gate';
const MAX_BODY = 64 * 1024;
const MEMORY_PICTURE_PATH = `/${MEMORY_PICTURE_PREFIX}`.toLowerCase();
const DENY = Object.freeze({ ok: false, status: 403, body: 'Unknown address' });

export function parseCookies(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
}

export function withoutCookie(header, name) {
    return String(header || '')
        .split(';')
        .map(s => s.trim())
        .filter(s => {
            if (!s) return false;
            const eq = s.indexOf('=');
            if (eq <= 0) return true;
            return s.slice(0, eq).trim() !== name;
        })
        .join('; ');
}

export function sessionCookieHeader(token, maxAgeSec) {
    return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export function clearCookieHeader() {
    return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function deviceLabel(userAgent) {
    const ua = String(userAgent || '');
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Android/.test(ua)) return 'Android';
    if (/Windows/.test(ua)) return 'Windows';
    if (/Linux/.test(ua)) return 'Linux';
    return 'Device';
}

export function isEventsStreamPath(pathname) {
    const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    return clean.toLowerCase() === '/api/events';
}

export function isPicturePath(pathname) {
    const lower = String(pathname || '').toLowerCase();
    return lower.startsWith('/user/images/') || lower.startsWith(MEMORY_PICTURE_PATH);
}

export function isGateRoutePath(pathname) {
    const lower = String(pathname || '').toLowerCase();
    return lower === '/__gate' || lower.startsWith('/__gate/');
}

export function isLongStreamPath(pathname) {
    const raw = String(pathname || '');
    const lower = (raw.length > 1 ? raw.replace(/\/+$/, '') : raw).toLowerCase();
    return isEventsStreamPath(lower) || lower === '/api/relay/stream' || lower === '/api/relay/start';
}

export function isNavigation(req, decodedPath = '') {
    if (req.method !== 'GET') return false;
    const pathname = decodedPath || String(req.url || '/').split('?')[0];
    if (isEventsStreamPath(pathname)) return false;
    const mode = String(req.headers['sec-fetch-mode'] || '');
    const dest = String(req.headers['sec-fetch-dest'] || '');
    if (mode === 'navigate' || dest === 'document') return true;
    const accept = String(req.headers.accept || '');
    if (req.headers['x-depart-nav'] === '1') return true;
    const lower = pathname.toLowerCase();
    return /text\/html/i.test(accept) && !lower.startsWith('/api/') && !lower.startsWith('/__gate/');
}

function hasUnsafePathChars(pathname) {
    return /[\u0000-\u001f\u007f\\]/.test(pathname)
        || pathname.includes('//')
        || pathname.split('/').some(seg => seg === '.' || seg === '..');
}

/**
 * Single canonical parser for Gate request URLs & `Host` headers.
 * Rejects `#` fragments, encoded path separators, control chars, dot-segments,
 * invalid/unlisted hosts, and parser differentials between raw path and WHATWG URL.
 */
export function parseSafeRequestPath(req, allowedHosts) {
    const decodeSafePath = (raw) => {
        let decoded;
        try {
            decoded = decodeURIComponent(raw);
        } catch {
            return { error: { ok: false, status: 400, body: { error: 'Bad request' } } };
        }
        return hasUnsafePathChars(decoded) ? { error: DENY } : { value: decoded };
    };

    const rawUrl = String(req.url || '/');
    if (rawUrl.includes('#')) return DENY;
    const rawPath = rawUrl.split('?', 1)[0];
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')
        || /%(?:2f|5c|00)/i.test(rawPath)
        || hasUnsafePathChars(rawPath)) {
        return DENY;
    }
    const rawDecoded = decodeSafePath(rawPath);
    if (rawDecoded.error) return rawDecoded.error;

    const parsedHost = parseSafeHostHeader(String(req.headers.host || ''), { protocol: 'https:' });
    if (!parsedHost) return DENY;
    const hostHeader = parsedHost.host;
    const rpId = parsedHost.hostname;
    const allowed = Array.isArray(allowedHosts) ? allowedHosts.map(h => String(h || '').trim().toLowerCase()).filter(Boolean) : [];
    const hostAllowed = allowed.some((entry) => {
        const parsedEntry = parseSafeHostHeader(entry, { protocol: 'https:' });
        if (!parsedEntry) return entry === rpId;
        return parsedEntry.port ? parsedEntry.host === hostHeader : parsedEntry.hostname === rpId;
    });
    if (!hostAllowed) return DENY;

    let url;
    try {
        url = new URL(rawUrl, `https://${hostHeader}`);
    } catch {
        return DENY;
    }
    if (url.username || url.password || url.hash !== '' || url.host !== hostHeader) {
        return DENY;
    }
    const urlDecoded = decodeSafePath(url.pathname);
    if (urlDecoded.error) return urlDecoded.error;

    return {
        ok: true,
        url,
        rpId,
        hostHeader,
        decodedPath: rawDecoded.value,
        decodedUrlPath: urlDecoded.value,
        forwardPath: `${url.pathname}${url.search}`,
    };
}

export function send(res, status, body, headers = {}) {
    const isText = typeof body === 'string';
    const payload = isText ? body : JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': isText ? 'text/html; charset=utf-8' : 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...headers,
    });
    res.end(payload);
}

export function locked(res) {
    send(res, 401, { error: 'locked', message: 'Your session timed out — sign in to continue.' }, { 'X-Depart-Gate': 'locked' });
}

export function sendPage(res, data, status = 200) {
    send(res, status, renderPage(data), {
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': GATE_PAGE_CSP,
    });
}

export async function readJson(req) {
    if (!/^application\/json\b/.test(String(req.headers['content-type'] || ''))) throw new Error('Expected JSON');
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) throw new Error('Too big');
        chunks.push(chunk);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
