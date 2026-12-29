/**
 * Depart Standalone Server (by Cantos AI).
 *
 * Thin composition root & lifecycle coordinator wiring:
 *   - Security middleware pipeline (loopback, Host/Origin, Gate HMAC, account guard, body limits)
 *   - Host control plane (/api/shutdown, /api/_admin/gate/*) & Setup Wizard (/api/setup/*)
 *   - Storage, Story Cards, Importer & Prompt Router (/api/*) + Partitioned SSE Bus (/api/events)
 *   - Local Relay (/api/relay/*) + Optional Passkey Gate bridge (in-process or isolated child)
 *   - Static mobile-first PWA shell (web/ + shared/) and per-user sandboxed media routes
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { DEFAULT_PORTS, resolveConfig } from './config.mjs';
import { createUserDirManager } from './user-dirs.mjs';
import { installSecurityMiddleware, MEDIA_SANDBOX_CSP } from './middleware/security.mjs';
import { parseSafeHostHeader } from './security/boundary.mjs';
import { createTokenizer } from './tokenizer.mjs';
import { createStoryEvents } from './storage-core.mjs';
import { createStoryCatalog } from './story-catalog.mjs';
import { createEventBus } from './routes/events-routes.mjs';
import { createStorageRouter } from './storage-routes.mjs';
import { registerAdminRoutes } from './routes/admin-routes.mjs';
import { registerSetupRoutes } from './routes/setup-routes.mjs';
import { registerUpdateRoutes } from './routes/update-routes.mjs';
import { createRelay } from './relay/index.mjs';
import { startGateBridge } from './gate/host-bridge.mjs';
import { buildSignedGateHeaders } from './gate/identity.mjs';
import { isRealPathUnderParent } from './util.mjs';
import { SAFE_USER_IMAGE_EXT } from './story-files.mjs';
import { RELAY_PREFIX } from '../shared/lib/constants.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const APP_VERSION = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version || '0.1.0'; }
    catch { return '0.1.0'; }
})();
const RUNTIME_OPTION_KEYS = new Set([
    '_resolved', 'resolvedConfig', 'overrides',
    'shutdownToken', 'onShutdown', 'onRestart', 'userHandle', 'gateProxySecret',
    'tokenizerDir', 'events', 'webDir', 'log', 'relayLog',
    'disableRelay', 'buildRelay', 'setupProbeTargets', 'setupFetch',
    'setupRemoteLookup', 'setupRemoteTransport', 'launchKoboldImpl',
    'updateProjectRoot', 'updateFetch', 'updateAutoCheckDelayMs', 'updateAutoCheckCadenceMs',
    'addonsProjectRoot', 'addonFetch',
    'onGateCrash',
]);

const COMPRESSIBLE_CT_RE = /^(?:application\/(?:json|javascript)|text\/(?:javascript|css|html|plain)|image\/svg\+xml)\b/i;

function installGzipCompression(app) {
    app.use((req, res, next) => {
        if (req.method === 'HEAD' || req.headers.range || !/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
            return next();
        }
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        let decided = false;
        let gz = null;

        const decide = (firstChunk, isFinal) => {
            decided = true;
            if (res.headersSent || res.statusCode !== 200 || res.getHeader('content-encoding')) return;
            const ct = String(res.getHeader('content-type') || '');
            if (!COMPRESSIBLE_CT_RE.test(ct)) return;
            const cl = Number(res.getHeader('content-length'));
            const chunkLen = firstChunk ? Buffer.byteLength(firstChunk) : 0;
            if (Number.isFinite(cl) && cl > 0 && cl < 1024) return;
            if (isFinal && (!Number.isFinite(cl) || cl <= 0) && chunkLen < 1024) return;
            res.removeHeader('content-length');
            res.setHeader('Content-Encoding', 'gzip');
            res.vary('Accept-Encoding');
            const etag = res.getHeader('etag');
            if (typeof etag === 'string' && etag.startsWith('"')) res.setHeader('ETag', `W/${etag}`);
            gz = zlib.createGzip({ level: 6 });
            let resPaused = false;
            gz.on('data', (buf) => { if (!origWrite(buf)) { resPaused = true; gz.pause(); } });
            gz.on('drain', () => { if (!resPaused) res.emit('drain'); });
            res.on('drain', () => { if (resPaused) { resPaused = false; gz?.resume(); } });
            gz.on('end', () => origEnd());
            gz.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
            res.once('close', () => { try { gz?.destroy(); } catch { /* ignore */ } });
        };

        res.write = (chunk, encoding, cb) => {
            if (!decided) decide(chunk, false);
            return gz ? gz.write(chunk, encoding, cb) : origWrite(chunk, encoding, cb);
        };
        res.end = (chunk, encoding, cb) => {
            let fn = cb;
            let enc = encoding;
            let data = chunk;
            if (typeof data === 'function') { fn = data; data = undefined; enc = undefined; }
            else if (typeof enc === 'function') { fn = enc; enc = undefined; }
            if (!decided) decide(data, true);
            if (!gz) return origEnd(data, enc, fn);
            if (fn) res.once('finish', fn);
            return data !== undefined ? gz.end(data, enc) : gz.end();
        };
        next();
    });
}

function extractConfigOverrides(config) {
    const out = {};
    for (const [key, val] of Object.entries(config || {})) {
        if (!RUNTIME_OPTION_KEYS.has(key) && val !== undefined) out[key] = val;
    }
    return out;
}

export async function createDepartServer(config = {}) {
    let initialOverrides = {};
    let resolved;
    if (config.resolvedConfig?._resolved === true) {
        resolved = config.resolvedConfig;
        initialOverrides = config.overrides && typeof config.overrides === 'object' ? { ...config.overrides } : {};
    } else if (config._resolved === true) {
        resolved = config;
        initialOverrides = {};
    } else {
        initialOverrides = extractConfigOverrides(config);
        resolved = resolveConfig({
            projectRoot: PROJECT_ROOT,
            defaultPort: DEFAULT_PORTS.app,
            defaultGatePort: DEFAULT_PORTS.gate,
            configPath: config.configPath || '',
            ignoreConfigFile: !config.configPath,
            overrides: initialOverrides,
        });
    }

    const host = resolved.host;
    const port = config.port ?? resolved.port;
    const dataRoot = resolved.dataRoot;
    const bootId = crypto.randomBytes(8).toString('hex');
    const userHandle = config.userHandle || 'default-user';
    const userDirManager = createUserDirManager({ dataRoot, defaultHandle: userHandle });
    const userDirs = userDirManager.defaultDirs;
    const gateProxySecret = typeof config.gateProxySecret === 'string' && config.gateProxySecret.length >= 16
        ? config.gateProxySecret
        : crypto.randomBytes(32).toString('base64url');
    const log = config.log || ((m) => console.info(`[Depart] ${m}`));
    for (const w of (resolved.configWarnings || [])) {
        log(`Config warning: ${w}`);
    }
    if (resolved.api?.enabled && !resolved.api?.baseUrl) {
        log('Config warning: api.enabled is true, but api.baseUrl was rejected or empty; Remote API is inactive.');
    }

    let activeAdminOp = '';
    const adminOpLock = {
        isBusy: () => Boolean(activeAdminOp),
        acquire(label) {
            if (activeAdminOp) return false;
            activeAdminOp = String(label || 'admin');
            return true;
        },
        release(label) {
            if (!label || activeAdminOp === label) activeAdminOp = '';
        },
    };

    const storyEvents = createStoryEvents();
    const storyCatalog = createStoryCatalog();
    const eventBus = createEventBus(config.events || {});
    const tokenizer = createTokenizer({ modelDir: config.tokenizerDir });

    let gateHandle = null;
    let relayHandle = null;
    let relayRouter = null;
    let setupController = null;
    let updateController = null;

    const app = express();
    app.disable('x-powered-by');
    installGzipCompression(app);

    const resolveAllowedHosts = () => {
        const src = config.gate?.hosts ?? resolved.gate?.hosts;
        const list = typeof src === 'function' ? src() : (Array.isArray(src) ? src : []);
        const set = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
        for (const h of list || []) {
            const raw = String(h || '').trim();
            if (!raw) continue;
            const candidate = !raw.startsWith('[') && raw.indexOf(':') !== raw.lastIndexOf(':')
                ? `[${raw}]`
                : raw;
            const parsed = parseSafeHostHeader(candidate);
            if (parsed) {
                set.add(parsed.hostname);
                set.add(parsed.bareHostname);
            }
        }
        return set;
    };

    const { requireAdmin, createLoopbackBearerMiddleware } = installSecurityMiddleware(app, {
        resolveAllowedHosts,
        gateProxySecret,
        userDirManager,
        defaultHandle: userHandle,
        relayPrefix: RELAY_PREFIX,
    });

    app.get('/api/ping', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const profile = req.user?.profile || { handle: userHandle, username: 'admin', role: 'admin' };
        res.json({
            ok: true,
            standalone: true,
            bootId,
            version: APP_VERSION,
            platform: process.platform,
            defaultPlayerName: profile.handle === userHandle ? resolved.defaults.playerName : 'Traveler',
            multiAccount: Boolean(gateHandle?.multiAccount),
            user: {
                handle: profile.handle,
                username: profile.username,
                role: profile.role,
                isAdmin: profile.role === 'admin',
            },
            ...(profile.role === 'admin' && updateController ? { update: updateController.getSummary() } : {}),
        });
    });

    let storageRouter = null;
    async function evictUserRuntime(handle) {
        const clean = String(handle || '').trim();
        if (!clean) return;
        const userRoot = userDirManager.userRoot(clean) || path.join(dataRoot, clean);
        try { await relayHandle?.evictUser?.(clean, userRoot); } catch { /* non-fatal */ }
        try { storageRouter?.evictUser?.(clean, userRoot); } catch { /* non-fatal */ }
        try { storyCatalog.evictBucket(userRoot); } catch { /* non-fatal */ }
        try { eventBus.closeUser(clean); } catch { /* non-fatal */ }
        userDirManager.evict(clean);
    }

    registerAdminRoutes(app, {
        shutdownToken: config.shutdownToken,
        onShutdown: config.onShutdown,
        createLoopbackBearerMiddleware,
        getGate: () => gateHandle,
        getConfig: () => resolved,
        gateStatePathOverride: config.gate?.statePath || '',
        dataRoot,
        userDirManager,
        evictUserRuntime,
        log,
    });

    // Direct-loopback Gate probe (when Gate runs in front, Gate intercepts /__gate/* before proxying).
    app.get('/__gate/status', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ gate: false, locked: false });
    });

    eventBus.register(app, '/api/events');

    async function buildRelayInstance(cfgObj) {
        if (typeof config.buildRelay === 'function') {
            return config.buildRelay(cfgObj);
        }
        const nextRouter = express.Router();
        const nextHandle = await createRelay(nextRouter, {
            kcpp: cfgObj.kcpp,
            api: cfgObj.api,
            painter: cfgObj.painter,
            tts: cfgObj.tts,
            profiles: cfgObj.profiles,
            relay: {
                ...cfgObj.relay,
                ...(config.disableTidy !== undefined ? { disableTidy: config.disableTidy } : {}),
            },
            modelsDir: cfgObj.modelsDir,
            imageModelsDir: cfgObj.imageModelsDir,
            catalog: storyCatalog,
            eventBus,
            storyEvents,
            userDirs,
            directoriesList: () => userDirManager.listAllUserDirs(),
            requireAdmin,
            remoteLookup: config.setupRemoteLookup || null,
            remoteTransportFactory: config.setupRemoteTransport || null,
            persistApiRouting: (patch, meta) => (setupController
                ? setupController.persistApiRouting(patch, meta)
                : Promise.reject(Object.assign(new Error('Setup controller unavailable.'), { status: 503 }))),
            log: config.relayLog || log,
        });
        return { router: nextRouter, handle: nextHandle };
    }

    if (!config.disableRelay) {
        const initial = await buildRelayInstance(resolved);
        relayRouter = initial.router;
        relayHandle = initial.handle;
        app.use(RELAY_PREFIX, (req, res, next) => {
            if (!relayRouter) return res.status(503).json({ error: 'Local AI backend is reconnecting.' });
            return relayRouter(req, res, next);
        });
    }

    setupController = registerSetupRoutes(app, {
        requireAdmin,
        getConfig: () => resolved,
        setConfig: (next) => { resolved = next; },
        getRelay: () => relayHandle,
        setRelay: ({ router, handle }) => {
            relayRouter = router;
            relayHandle = handle;
        },
        buildRelayInstance,
        initialOverrides,
        disableRelay: Boolean(config.disableRelay),
        projectRoot: PROJECT_ROOT,
        setupProbeTargets: config.setupProbeTargets || null,
        setupFetch: config.setupFetch || null,
        setupRemoteLookup: config.setupRemoteLookup || null,
        setupRemoteTransport: config.setupRemoteTransport || null,
        launchKoboldImpl: typeof config.launchKoboldImpl === 'function' ? config.launchKoboldImpl : null,
        adminOpLock,
        onConfigChanged: () => updateController?.syncScheduler?.(),
        eventBus,
        log,
    });

    updateController = registerUpdateRoutes(app, {
        requireAdmin,
        getConfig: () => resolved,
        setConfig: (next) => { resolved = next; },
        getRelay: () => relayHandle,
        projectRoot: config.updateProjectRoot || resolved.projectRoot || PROJECT_ROOT,
        updateFetch: config.updateFetch || null,
        onRestart: typeof config.onRestart === 'function' ? config.onRestart : null,
        adminOpLock,
        bootId,
        ...(config.updateAutoCheckDelayMs !== undefined ? { autoCheckDelayMs: config.updateAutoCheckDelayMs } : {}),
        ...(config.updateAutoCheckCadenceMs !== undefined ? { autoCheckCadenceMs: config.updateAutoCheckCadenceMs } : {}),
        log,
    });

    storageRouter = createStorageRouter({
        tokenizer,
        getRelay: () => relayHandle,
        storyEvents,
        catalog: storyCatalog,
        eventBus,
        defaultPlayerName: (handle) => (handle === userHandle ? resolved.defaults.playerName : 'Traveler'),
        tts: resolved.tts,
        requireAdmin,
        projectRoot: config.addonsProjectRoot || config.updateProjectRoot || resolved.projectRoot || PROJECT_ROOT,
        getConfig: () => resolved,
        addonFetch: config.addonFetch || config.updateFetch || null,
    });
    app.use('/api', storageRouter);

    function sendSandboxedMedia(res, baseDir, fullPath, extraHeaders = {}) {
        let stat;
        try { stat = fs.statSync(fullPath); } catch { return res.sendStatus(404); }
        if (!isRealPathUnderParent(baseDir, fullPath) || !stat.isFile()) return res.sendStatus(404);
        res.set({
            'Cache-Control': 'no-store',
            'Content-Security-Policy': MEDIA_SANDBOX_CSP,
            'X-Content-Type-Options': 'nosniff',
            ...extraHeaders,
        });
        return res.sendFile(fullPath, { etag: false, lastModified: false });
    }

    // Safe path-confined per-user image serving (allowlisted raster formats, symlink-checked, always no-store).
    app.get(/^\/user\/images\/(.+)$/, (req, res) => {
        const dirs = req.user?.directories;
        if (!dirs?.userImages) return res.sendStatus(403);
        let raw = '';
        try { raw = decodeURIComponent(req.params[0] || ''); } catch { return res.sendStatus(400); }
        if (!SAFE_USER_IMAGE_EXT.test(raw)) return res.sendStatus(404);
        return sendSandboxedMedia(res, dirs.userImages, path.join(dirs.userImages, raw), { 'Referrer-Policy': 'no-referrer' });
    });

    // Character avatar serving (confined to per-user characters/*.png, symlink-checked).
    app.get('/characters/:file', (req, res) => {
        const dirs = req.user?.directories;
        if (!dirs?.characters) return res.sendStatus(403);
        const file = String(req.params.file || '');
        if (!file.toLowerCase().endsWith('.png')) return res.sendStatus(404);
        return sendSandboxedMedia(res, dirs.characters, path.join(dirs.characters, path.basename(file)));
    });

    app.use('/shared', express.static(path.join(PROJECT_ROOT, 'shared'), {
        etag: true,
        lastModified: true,
        setHeaders(res, filePath) {
            res.setHeader('Cache-Control', 'no-cache');
            if (filePath.endsWith('.mjs')) res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        },
    }));

    const webDir = config.webDir || path.join(PROJECT_ROOT, 'web');
    // Standalone static pages (same auth, CSP, and cache policy as the app shell).
    for (const [route, file] of [['/about', 'about.html'], ['/help', 'help.html'], ['/guide', 'guide.html']]) {
        app.get(route, (_req, res) => {
            const pageFile = path.join(webDir, file);
            if (!fs.existsSync(pageFile)) return res.sendStatus(404);
            res.set({ 'Cache-Control': 'no-cache' });
            return res.sendFile(pageFile);
        });
    }
    if (fs.existsSync(webDir)) {
        app.use(express.static(webDir, {
            etag: true,
            lastModified: true,
            setHeaders(res) { res.setHeader('Cache-Control', 'no-cache'); },
        }));
    }

    // Scrubbed error handler: never leak stack traces, host paths, or malformed JSON prose snippets.
    app.use((err, _req, res, _next) => {
        const status = Number(err?.status || err?.statusCode) || 500;
        const msg = status === 413 ? 'Payload too large' : (status === 400 ? 'Bad request' : 'Server error');
        if (!res.headersSent) res.status(status).json({ error: msg });
        else res.destroy();
    });

    const server = http.createServer({ noDelay: true }, app);
    server.requestTimeout = 0;
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 70_000;
    let boundPort = port;

    async function listen() {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, host, () => {
                server.off('error', reject);
                boundPort = server.address().port;
                resolve();
            });
        });

        const gateCfg = config.gate
            ? {
                ...resolved.gate,
                ...config.gate,
                separateProcess: config.gate.separateProcess !== undefined
                    ? Boolean(config.gate.separateProcess)
                    : resolved.gate.separateProcess,
            }
            : resolved.gate;
        if (gateCfg?.enabled) {
            gateHandle = await startGateBridge({
                gateCfg,
                upstreamPort: boundPort,
                dataRoot,
                proxySecret: gateProxySecret,
                log: gateCfg.log || log,
                quiet: Boolean(config.log),
                onCrash: config.onGateCrash || null,
            });
        }
        return boundPort;
    }

    async function close() {
        setupController?.close?.();
        updateController?.close?.();
        eventBus.close();
        const closed = server.listening
            ? new Promise(resolve => server.close(() => resolve()))
            : Promise.resolve();
        server.closeIdleConnections?.();
        if (gateHandle) {
            await gateHandle.close();
            gateHandle = null;
        }
        if (relayHandle) {
            await relayHandle.close();
            relayHandle = null;
        }
        server.closeAllConnections?.();
        await closed;
    }

    return {
        app,
        server,
        listen,
        close,
        get port() { return boundPort; },
        get config() { return resolved; },
        userDirs,
        dirsForHandle: userDirManager.dirsForHandle,
        evictUserRuntime,
        gateProxySecret,
        signGateHeaders: (opts = {}) => buildSignedGateHeaders({ secret: gateProxySecret, ...opts }),
        tokenizer,
        storyCatalog,
        eventBus,
        getRelay: () => relayHandle,
        getGate: () => gateHandle,
    };
}
