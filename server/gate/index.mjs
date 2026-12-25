/**
 * Depart Gate: Multi-account Passkey / Face ID, accessible scrypt Password, and Pairing proxy.
 *
 * Thin composition root wiring store, stream tracker, LRU throttle, WebAuthn challenges,
 * session manager, `/__gate/*` route handler, and signed loopback upstream proxy.
 */
import http from 'node:http';
import path from 'node:path';
import { isAdminControlPath, isLoopbackAddress } from '../security/boundary.mjs';
import { createGateStore } from './store.mjs';
import { executeGateAdminAction } from './admin.mjs';
import { clampPasswordMinLength } from './password.mjs';
import { isPublicPath } from './identity.mjs';
import { createChallengeStore } from './webauthn.mjs';
import { createGateThrottle } from './throttle.mjs';
import { createStreamTracker } from './streams.mjs';
import { createSessionManager } from './sessions.mjs';
import { createGateProxy } from './proxy.mjs';
import { createGateRouteHandler } from './routes.mjs';
import {
    isEventsStreamPath,
    isGateRoutePath,
    isNavigation,
    locked,
    parseSafeRequestPath,
    send,
    sendPage,
} from './http-utils.mjs';

export function createGate(options) {
    const now = options.now || Date.now;
    const log = options.log || ((msg) => console.log(`[Depart Gate] ${msg}`));

    // Fail closed if proxySecret is missing or shorter than 16 chars.
    const readProxySecret = () => (typeof options.proxySecret === 'function' ? options.proxySecret() : options.proxySecret);
    const initialSecret = readProxySecret();
    if (typeof initialSecret !== 'string' || initialSecret.length < 16) {
        throw new Error('createGate requires a proxySecret of at least 16 characters');
    }
    const getProxySecret = () => {
        const raw = readProxySecret();
        if (typeof raw !== 'string' || raw.length < 16) {
            throw new Error('Gate proxySecret is missing or too short');
        }
        return raw;
    };

    const getPasswordMinLength = () => {
        const raw = typeof options.passwordMinLength === 'function' ? options.passwordMinLength() : options.passwordMinLength;
        return clampPasswordMinLength(raw, 12);
    };

    const dataRoot = options.dataRoot || path.dirname(path.dirname(options.statePath));
    const store = createGateStore({
        statePath: options.statePath,
        seedStatePath: options.seedStatePath,
        now,
        log,
        lock: options.lock !== false,
    });
    const streams = createStreamTracker({ store, now, streamCheckMs: options.streamCheckMs });
    const throttle = createGateThrottle({ now });
    const challenges = createChallengeStore({ now });
    const sessions = createSessionManager({
        store,
        streams,
        now,
        tailscaleServe: options.tailscaleServe,
        getPasswordMinLength,
    });
    const gateProxy = createGateProxy({
        upstreamPort: options.upstreamPort,
        getProxySecret,
        streams,
    });
    const gateRoute = createGateRouteHandler({
        store,
        sessions,
        streams,
        throttle,
        challenges,
        statePath: options.statePath,
        getPasswordMinLength,
        now,
        log,
    });

    function adminHandle(action, payload = {}) {
        return executeGateAdminAction({
            store,
            statePath: options.statePath,
            dataRoot,
            getPasswordMinLength,
            getHosts: () => options.hosts(),
            now,
            log,
            revokeAccountSessions: sessions.revokeAccountSessions,
            revokeAllSessions: sessions.revokeAllSessions,
            clearPwThrottle: throttle.clearPassword,
            onAccountAuthChanged: sessions.bumpAuthEpoch,
            onAccountRemoved: sessions.pruneAuthEpoch,
        }, action, payload);
    }

    async function handle(req, res) {
        try {
            if (!isLoopbackAddress(req.socket.remoteAddress)) return send(res, 403, 'Forbidden');
            const parsed = parseSafeRequestPath(req, options.hosts());
            if (!parsed.ok) return send(res, parsed.status, parsed.body);
            const { url, rpId, hostHeader, decodedPath, decodedUrlPath, forwardPath } = parsed;
            const login = sessions.trustedTailscaleLogin(req, rpId);

            if (!sessions.passesPreAuthTailscaleFilter(login)) {
                return send(res, 403, "This Tailscale account can't open Depart.");
            }
            if (isGateRoutePath(decodedPath) || isGateRoutePath(decodedUrlPath)) {
                if (url.pathname !== '/__gate' && !url.pathname.startsWith('/__gate/')) {
                    return send(res, 403, 'Unknown address');
                }
                return await gateRoute(req, res, url, rpId, hostHeader, login);
            }
            if (isAdminControlPath(decodedPath) || isAdminControlPath(decodedUrlPath)) {
                return send(res, 403, { error: 'Forbidden' });
            }

            const { session, account, tailscaleMismatch } = sessions.currentSessionAndAccount(req, login);
            if (tailscaleMismatch) {
                return send(res, 403, "This Tailscale account can't open Depart.");
            }
            if (session && account) {
                const isEvents = req.method === 'GET' && (isEventsStreamPath(decodedPath) || isEventsStreamPath(decodedUrlPath));
                const cleanUrlPath = decodedUrlPath.length > 1 ? decodedUrlPath.replace(/\/+$/, '').toLowerCase() : decodedUrlPath.toLowerCase();
                const isUpdateApply = req.method === 'POST' && cleanUrlPath === '/api/update/apply';
                if ((!isEvents && isNavigation(req, decodedPath)) || isUpdateApply) sessions.touch(session);
                const fresh = sessions.freshForSensitive(session);
                return gateProxy.proxy(req, res, { session, account, fresh, forwardPath, decodedPath: decodedUrlPath });
            }
            if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === decodedPath && isPublicPath(url.pathname)) {
                return gateProxy.proxy(req, res, { session: null, account: null, forwardPath, decodedPath });
            }
            if (isNavigation(req, decodedPath)) return sendPage(res, sessions.unlockData(rpId));
            return locked(res);
        } catch (error) {
            log(`Error: ${error.message}`);
            if (!res.headersSent) send(res, 500, { error: 'Gate error' });
            else res.destroy();
        }
    }

    const server = http.createServer({ noDelay: true }, handle);
    server.requestTimeout = 0;
    server.keepAliveTimeout = 120_000;
    server.headersTimeout = 125_000;
    server.on('upgrade', (_req, socket) => socket.destroy());
    let boundPort = options.port ?? null;

    return {
        server,
        store,
        get state() { return store.state; },
        get port() { return boundPort; },
        adminHandle,
        listen() {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(options.port, '127.0.0.1', () => {
                    server.off('error', reject);
                    boundPort = server.address().port;
                    resolve(boundPort);
                });
            });
        },
        async close() {
            streams.close();
            store.close();
            gateProxy.close();
            const closed = new Promise(resolve => server.close(() => resolve()));
            server.closeAllConnections?.();
            await closed;
        },
    };
}
