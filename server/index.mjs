/**
 * Depart Standalone Server CLI entry point (by Cantos AI).
 *
 * Loads defaults -> config.local.json (or DEPART_CONFIG) -> DEPART_* env vars.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORTS, resolveConfig } from './config.mjs';
import { createDepartServer } from './app.mjs';
import { pidFilePath, removePidFile, spawnWithLogFile, writePidFile } from './platform.mjs';
import { RESTART_EXIT_CODE } from './updater.mjs';

const ENTRY_FILE = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(ENTRY_FILE), '..');
const cfg = resolveConfig({ defaultPort: DEFAULT_PORTS.app, defaultGatePort: DEFAULT_PORTS.gate });
const shutdownToken = crypto.randomBytes(24).toString('hex');

let shuttingDown = false;
let childSpawned = false;
let srv = null;
const pidFile = pidFilePath(cfg.dataRoot);

async function shutdown(reason, code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[Depart] Shutting down (${reason})...`);
    const deadline = setTimeout(() => {
        if (!childSpawned) removePidFile(pidFile, process.pid);
        process.exit(code);
    }, 5000);
    deadline.unref();
    try { await srv?.close(); } catch { /* ignore */ }
    if (!childSpawned) removePidFile(pidFile, process.pid);
    process.exit(code);
}

async function restartAfterUpdate() {
    if (process.env.DEPART_SUPERVISED === '1') return shutdown('update-restart', RESTART_EXIT_CODE);
    if (shuttingDown) return;
    shuttingDown = true;
    console.info('[Depart] Restarting after update...');
    let closeTimer = null;
    try {
        await Promise.race([
            srv?.close(),
            new Promise((resolve) => {
                closeTimer = setTimeout(resolve, 5000);
                closeTimer.unref?.();
            }),
        ]);
    } catch { /* ignore */ } finally {
        clearTimeout(closeTimer);
    }
    removePidFile(pidFile, process.pid);
    try {
        spawnWithLogFile(process.execPath, [ENTRY_FILE], {
            logFile: cfg.logFile,
            cwd: PROJECT_ROOT,
            env: { ...process.env },
            detached: true,
            windowsHide: true,
            optionalLog: true,
        }).unref();
        childSpawned = true;
    } catch (err) {
        console.error('[Depart] Failed to relaunch:', err?.message || err);
    }
    process.exit(0);
}

srv = await createDepartServer({
    resolvedConfig: cfg,
    shutdownToken,
    onShutdown: () => { void shutdown('api', 0); },
    onRestart: () => { void restartAfterUpdate(); },
});
const actualPort = await srv.listen();
try {
    writePidFile(pidFile, {
        pid: process.pid,
        host: cfg.host,
        port: actualPort,
        gatePort: cfg.gate.enabled ? (srv.getGate()?.port ?? cfg.gate.port) : null,
        backend: cfg.kcpp.backend,
        shutdownToken,
        startedAt: new Date().toISOString(),
    });
} catch { /* non-fatal */ }
console.info(`[Depart] Standalone server listening on http://${cfg.host}:${actualPort}`);
if (cfg.gate.enabled && srv.getGate()) {
    const g = srv.getGate();
    const pidNote = g.pid ? ` [isolated PID ${g.pid}]` : '';
    console.info(`[Depart] Passkey Gate listening on http://127.0.0.1:${g.port ?? cfg.gate.port}${pidNote} -> ${cfg.host}:${actualPort}`);
}

process.on('exit', () => {
    if (!childSpawned) removePidFile(pidFile, process.pid);
});
for (const sig of ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? [] : ['SIGHUP'])]) {
    process.on(sig, () => { void shutdown(sig, 0); });
}
process.on('unhandledRejection', (err) => {
    console.error('[Depart] Unhandled rejection:', err?.code || err?.name || 'Error');
});
process.on('uncaughtException', (err) => {
    console.error('[Depart] Uncaught exception:', err?.code || err?.name || 'Error');
    void shutdown('uncaughtException', 1);
});
