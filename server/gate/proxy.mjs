/**
 * Depart Gate: Signed upstream HTTP proxy to Depart on loopback.
 *
 * Signs EVERY upstream request with `X-Depart-Gate-Auth`, strips spoofable headers &
 * Gate's own cookie, enforces per-session stream/in-flight caps, and guards against
 * slow-trickle request bodies pinning shared keep-alive sockets.
 */
import http from 'node:http';
import { buildSignedGateHeaders, stripUntrustedProxyHeaders } from './identity.mjs';
import {
    COOKIE,
    isLongStreamPath,
    isNavigation,
    isPicturePath,
    send,
    sendPage,
    withoutCookie,
} from './http-utils.mjs';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer', 'transfer-encoding'];
const PROXY_BODY_IDLE_MS = 30_000;

export function createGateProxy({ upstreamPort, getProxySecret, streams }) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

    function proxy(req, res, { session = null, account = null, fresh = false, forwardPath = '', decodedPath = '' } = {}) {
        const targetPath = forwardPath || String(req.url || '/');
        const checkPath = decodedPath || targetPath.split('?', 1)[0];
        const isLongStream = isLongStreamPath(checkPath);

        if (session) {
            const admission = streams.canAccept(session.hash, isLongStream);
            if (!admission.ok) {
                return send(res, 429, { error: admission.error }, { 'Retry-After': '1' });
            }
        }

        const headers = { ...req.headers };
        for (const name of HOP_BY_HOP) delete headers[name];
        stripUntrustedProxyHeaders(headers);
        const cookie = withoutCookie(req.headers.cookie, COOKIE);
        if (cookie) headers.cookie = cookie;
        else delete headers.cookie;

        Object.assign(headers, buildSignedGateHeaders({
            secret: getProxySecret(),
            method: req.method,
            originalUrl: targetPath,
            account,
            fresh,
        }));

        const picture = isPicturePath(checkPath);
        if (picture) {
            delete headers['if-none-match'];
            delete headers['if-modified-since'];
        }

        let answerStream = null;
        let streamEntry = null;
        let bodyIdleTimer = null;
        const clearBodyIdleTimer = () => {
            if (bodyIdleTimer) {
                clearTimeout(bodyIdleTimer);
                bodyIdleTimer = null;
            }
        };
        const unregisterStream = () => {
            clearBodyIdleTimer();
            if (!streamEntry) return;
            const e = streamEntry;
            streamEntry = null;
            streams.untrack(e);
        };

        if (isLongStream) headers.connection = 'close';
        const upstream = http.request({
            host: '127.0.0.1',
            port: upstreamPort,
            method: req.method,
            path: targetPath,
            headers,
            agent: isLongStream ? false : agent,
        }, (answer) => {
            answerStream = answer;
            const out = { ...answer.headers };
            delete out['www-authenticate'];
            for (const name of HOP_BY_HOP) delete out[name];
            if (isLongStream) out.connection = 'close';
            if (picture) {
                out['cache-control'] = 'no-store';
                delete out.etag;
                delete out['last-modified'];
            }
            res.writeHead(answer.statusCode || 502, answer.statusMessage, out);
            answer.pipe(res);
            answer.on('error', () => {
                unregisterStream();
                res.destroy();
            });
            answer.once('close', unregisterStream);
        });

        // Track EVERY active authenticated response by session.hash so SSE, relay turns,
        // and voice streams are immediately destroyed on session expiry or revocation.
        if (session) {
            streamEntry = {
                hash: session.hash,
                accountId: session.accountId,
                isLongStream,
                destroy() {
                    clearBodyIdleTimer();
                    try { answerStream?.unpipe?.(res); } catch { /* ignore */ }
                    try { answerStream?.destroy(); } catch { /* ignore */ }
                    try { upstream.destroy(); } catch { /* ignore */ }
                    try {
                        if (res.headersSent && !res.writableEnded && isLongStream) {
                            res.end(() => { try { res.destroy(); } catch { /* ignore */ } });
                            setTimeout(() => { try { if (!res.destroyed) res.destroy(); } catch { /* ignore */ } }, 100).unref?.();
                        } else {
                            res.destroy();
                        }
                    } catch { /* ignore */ }
                },
            };
            streams.track(streamEntry);
        }

        // Guard against slow-trickle request bodies pinning shared Agent sockets indefinitely.
        const trackBodyIdle = req.method !== 'GET' && req.method !== 'HEAD' && !req.complete;
        const bumpBodyTimer = trackBodyIdle ? () => {
            clearBodyIdleTimer();
            bodyIdleTimer = setTimeout(() => {
                bodyIdleTimer = null;
                unregisterStream();
                try { upstream.destroy(); } catch { /* ignore */ }
                if (!res.headersSent) send(res, 408, { error: 'Request body timed out.' });
                else try { res.destroy(); } catch { /* ignore */ }
            }, PROXY_BODY_IDLE_MS);
            bodyIdleTimer.unref?.();
        } : null;

        upstream.on('error', () => {
            unregisterStream();
            if (!res.headersSent) {
                if (isNavigation(req, checkPath)) {
                    sendPage(res, { view: 'offline', message: "Depart isn't answering on the host. Make sure Depart is running." }, 502);
                } else {
                    send(res, 502, { error: "Depart isn't answering on the host." });
                }
            } else {
                res.destroy();
            }
        });
        upstream.once('close', unregisterStream);
        res.on('close', () => {
            unregisterStream();
            if (!res.writableFinished) upstream.destroy();
        });
        res.once('finish', unregisterStream);
        req.pipe(upstream);
        if (bumpBodyTimer) {
            bumpBodyTimer();
            req.on('data', bumpBodyTimer);
            req.once('end', clearBodyIdleTimer);
            req.once('close', clearBodyIdleTimer);
        }
    }

    return {
        proxy,
        close() {
            agent.destroy();
        },
    };
}
