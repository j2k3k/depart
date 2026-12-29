/**
 * Ordered HTTP security middleware pipeline for Depart:
 *   1. Strict loopback socket + WHATWG URL Host allowlist + baseline CSRF + security headers
 *   2. Signed Gate -> Depart HMAC identity verification (or direct loopback admin)
 *   3. Tightened HTTPS Origin enforcement for Gate-signed mutating requests
 *   4. Shared-device `X-Depart-Account` consistency guard
 *   5. Declarative route-policy guard & JSON body-size limit lookup
 */
import crypto from 'node:crypto';
import express from 'express';
import {
    CLIENT_ACCOUNT_HEADER,
    hasUntrustedProxyHeaders,
    isAdminControlPath,
    isLoopbackAddress,
    isLoopbackHost,
    parseSafeHostHeader,
    validateSameOrigin,
} from '../security/boundary.mjs';
import {
    GATE_ACCOUNT_ID_HEADER,
    GATE_AUTH_HEADER,
    GATE_FRESH_HEADER,
    GATE_ROLE_HEADER,
    GATE_USER_HEADER,
    GATE_USERNAME_HEADER,
    isPublicPath,
    verifyGateIdentity,
} from '../gate/identity.mjs';

export const MEDIA_SANDBOX_CSP = "default-src 'none'; sandbox";

const APP_CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: data:",
    "connect-src 'self'",
    "font-src 'self' data:",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

export function installSecurityMiddleware(app, {
    resolveAllowedHosts,
    gateProxySecret,
    userDirManager,
    defaultHandle = 'default-user',
    relayPrefix = '/api/relay',
}) {
    const jsonTight = express.json({ limit: '64kb', inflate: false });
    const jsonVoice = express.json({ limit: '256kb', inflate: false });
    const jsonVoiceUpload = express.json({ limit: '1600kb', inflate: false });
    const jsonMedium = express.json({ limit: '1mb', inflate: true });
    const jsonMemory = express.json({ limit: '16mb', inflate: true });
    const jsonImportExternal = express.json({ limit: '36mb', inflate: true });
    const jsonDefault = express.json({ limit: '50mb', inflate: true });
    const lowerRelayPrefix = String(relayPrefix || '/api/relay').toLowerCase();

    const rejectSignedGate = (req, res, next) => {
        if (
            req.gateSigned
            || !req.parsedHost
            || !isLoopbackHost(req.parsedHost.hostname)
            || hasUntrustedProxyHeaders(req.headers)
        ) {
            res.set('Cache-Control', 'no-store');
            return res.status(403).json({ error: 'Forbidden' });
        }
        return next();
    };

    const requireAdmin = (req, res, next) => {
        if (!req.user?.profile?.handle || req.user?.profile?.role !== 'admin') {
            res.set('Cache-Control', 'no-store');
            return res.status(403).json({ error: 'Admin permission required.' });
        }
        return next();
    };

    const createLoopbackBearerMiddleware = (token) => {
        const expectedBuf = crypto.createHash('sha256').update(token).digest();
        return (req, res, next) => {
            res.set('Cache-Control', 'no-store');
            return rejectSignedGate(req, res, () => {
                const auth = String(req.headers.authorization || '');
                const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.body?.token || '').trim();
                if (!provided) {
                    return res.status(401).json({ error: 'Unauthorized' });
                }
                const providedBuf = crypto.createHash('sha256').update(provided).digest();
                if (!crypto.timingSafeEqual(expectedBuf, providedBuf)) {
                    return res.status(403).json({ error: 'Forbidden' });
                }
                return next();
            });
        };
    };

    // 1. Loopback socket, WHATWG URL Host allowlist, baseline CSRF Origin guard, and security headers.
    app.use((req, res, next) => {
        if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
            return res.status(403).json({ error: 'Forbidden' });
        }
        const allowed = resolveAllowedHosts();
        const parsedHost = parseSafeHostHeader(req.headers.host);
        if (!parsedHost || (!allowed.has(parsedHost.hostname) && !allowed.has(parsedHost.bareHostname))) {
            return res.status(403).json({ error: 'Forbidden host' });
        }
        req.parsedHost = parsedHost;

        const originCheck = validateSameOrigin({
            method: req.method,
            headers: req.headers,
            host: parsedHost,
            allowedHosts: allowed,
        });
        if (!originCheck.ok) {
            return res.status(403).json({ error: originCheck.error });
        }
        // Block browser cross-site GET/HEAD subresource probing against all /api/* endpoints.
        const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
        if (secFetchSite === 'cross-site' && String(req.path || '').toLowerCase().startsWith('/api/')) {
            return res.status(403).json({ error: 'Cross-site API request blocked' });
        }

        res.set({
            'Content-Security-Policy': APP_CSP,
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        });
        return next();
    });

    // 2. Signed Gate -> Depart trust boundary (or direct loopback local-admin).
    app.use((req, res, next) => {
        const authHeader = req.headers[GATE_AUTH_HEADER];
        if (typeof authHeader === 'string' && authHeader.length > 0) {
            const accountId = String(req.headers[GATE_ACCOUNT_ID_HEADER] || '');
            const handle = String(req.headers[GATE_USER_HEADER] || '');
            const role = String(req.headers[GATE_ROLE_HEADER] || '');
            const username = String(req.headers[GATE_USERNAME_HEADER] || '');
            const fresh = String(req.headers[GATE_FRESH_HEADER] || '');
            const valid = verifyGateIdentity({
                secret: gateProxySecret,
                header: authHeader,
                method: req.method,
                originalUrl: req.originalUrl,
                accountId,
                handle,
                role,
                username,
                fresh,
            });
            if (!valid) {
                return res.status(403).json({ error: 'Forbidden' });
            }
            req.gateSigned = true;
            req.gateFresh = fresh === '1';
            if (role === 'anon') {
                if ((req.method === 'GET' || req.method === 'HEAD') && isPublicPath(req.path)) {
                    req.gateAnon = true;
                    return next();
                }
                return res.status(403).json({ error: 'Forbidden' });
            }
            if ((role !== 'admin' && role !== 'member') || !accountId) {
                return res.status(403).json({ error: 'Forbidden' });
            }
            const dirs = userDirManager.dirsForHandle(handle, { ensure: true });
            if (!dirs) {
                return res.status(403).json({ error: 'Forbidden' });
            }
            req.user = {
                profile: {
                    id: accountId,
                    handle: dirs.handle,
                    username: username || dirs.handle,
                    role,
                },
                directories: dirs,
            };
            return next();
        }

        // Unsigned request: allowed ONLY on direct loopback Host with NO reverse-proxy or Tailscale headers.
        if (!req.parsedHost || !isLoopbackHost(req.parsedHost.hostname) || hasUntrustedProxyHeaders(req.headers)) {
            return res.status(403).json({ error: 'Forbidden' });
        }
        req.gateSigned = false;
        req.gateFresh = true;
        req.user = {
            profile: {
                id: 'local-admin',
                handle: defaultHandle,
                username: 'admin',
                role: 'admin',
            },
            directories: userDirManager.defaultDirs,
        };
        return next();
    });

    // 3. Tightened HTTPS Origin enforcement for Gate-signed mutating requests.
    app.use((req, res, next) => {
        if (!req.gateSigned) return next();
        const check = validateSameOrigin({
            method: req.method,
            headers: req.headers,
            host: req.parsedHost,
            allowedHosts: resolveAllowedHosts(),
            requireOrigin: true,
            requireHttps: true,
        });
        if (!check.ok) {
            return res.status(403).json({ error: check.error });
        }
        return next();
    });

    // 4. Shared-device X-Depart-Account consistency guard.
    app.use((req, res, next) => {
        if (!req.user?.profile?.handle) return next();
        const lowerPath = String(req.path || '').toLowerCase();
        if (lowerPath === '/api/ping' || isAdminControlPath(lowerPath)) {
            return next();
        }
        const claimed = typeof req.headers[CLIENT_ACCOUNT_HEADER] === 'string'
            ? req.headers[CLIENT_ACCOUNT_HEADER].trim()
            : '';
        if (claimed && claimed !== req.user.profile.handle) {
            res.set('Cache-Control', 'no-store');
            return res.status(409).json({ error: 'Account changed', code: 'account-changed' });
        }
        const isBrowserFetch = String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'same-origin';
        const isMutatingApi = lowerPath.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
        if (req.gateSigned && isBrowserFetch && isMutatingApi && !claimed) {
            res.set('Cache-Control', 'no-store');
            return res.status(409).json({ error: 'Account changed', code: 'account-changed' });
        }
        return next();
    });

    // 5. Declarative route-policy guard & JSON body-limit lookup (single dispatch, zero drift).
    const bodyLimitRules = [
        { match: (p) => isAdminControlPath(p), guard: rejectSignedGate, parser: jsonTight },
        { match: (p) => p === '/api/setup' || p.startsWith('/api/setup/'), guard: requireAdmin, parser: jsonTight },
        { match: (p) => p === '/api/update' || p.startsWith('/api/update/'), guard: requireAdmin, parser: jsonTight },
        { match: (p) => p === '/api/addons' || p.startsWith('/api/addons/'), guard: null, parser: jsonTight },
        { match: (p) => p === `${lowerRelayPrefix}/routing` || p === `${lowerRelayPrefix}/remote-models`, guard: requireAdmin, parser: jsonTight },
        { match: (p) => p === `${lowerRelayPrefix}/voices/upload`, guard: null, parser: jsonVoiceUpload },
        { match: (p) => p === `${lowerRelayPrefix}/voices`, guard: null, parser: jsonVoice },
        { match: (p) => p === '/api/settings/save' || p === '/api/depart/world-rules/packs', guard: null, parser: jsonMedium },
        { match: (p) => p === '/api/images/upload', guard: null, parser: jsonMemory },
        { match: (p) => p === '/api/import/external' || p.startsWith('/api/import/external/'), guard: null, parser: jsonImportExternal },
        { match: (p) => p === `${lowerRelayPrefix}/memory` || p.startsWith(`${lowerRelayPrefix}/memory/`), guard: null, parser: jsonMemory },
    ];
    app.use((req, res, next) => {
        const lowerPath = String(req.path || '').toLowerCase();
        const cleanPath = lowerPath.length > 1 ? lowerPath.replace(/\/+$/, '') : lowerPath;
        const rule = bodyLimitRules.find(r => r.match(cleanPath));
        if (!rule) return jsonDefault(req, res, next);
        if (!rule.guard) return rule.parser(req, res, next);
        return rule.guard(req, res, (err) => {
            if (err) return next(err);
            return rule.parser(req, res, next);
        });
    });

    return { requireAdmin, createLoopbackBearerMiddleware };
}
