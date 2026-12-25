/**
 * Dedicated standalone Node.js process for Depart Gate (Passkey / Face ID + Password proxy).
 *
 * Security invariants:
 *  - Receives its complete runtime config & ephemeral 256-bit `proxySecret` strictly via parent
 *    fork IPC `init` (zero `DEPART_GATE_*` env vars, zero duplicate `resolveConfig()`).
 *  - Registers termination signal/disconnect handlers BEFORE `listen()` so early exits release `state.lock`.
 *  - Pushes `accountCount` on `ready` and after every `admin` call so Depart never reads `state.json`.
 */
import { createGate } from './index.mjs';

if (typeof process.send !== 'function') {
    console.error('[Depart Gate] Refusing to start standalone without parent IPC channel (missing ephemeral proxySecret).');
    process.exit(1);
}

let gate = null;
let closing = false;
async function shutdown(code = 0) {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(code), 3000);
    deadline.unref();
    try { await gate?.close(); } catch { /* ignore */ }
    process.exit(code);
}

for (const sig of ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? [] : ['SIGHUP'])]) {
    process.on(sig, () => { void shutdown(0); });
}
process.on('disconnect', () => { void shutdown(0); });

const ipcInit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    const onMsg = (msg) => {
        if (msg && msg.cmd === 'init') {
            clearTimeout(timer);
            process.off('message', onMsg);
            resolve(msg);
        }
    };
    process.on('message', onMsg);
});

const proxySecret = typeof ipcInit?.proxySecret === 'string' ? ipcInit.proxySecret : '';
if (proxySecret.length < 16) {
    console.error('[Depart Gate] Refusing to start: missing ephemeral proxySecret from parent IPC init.');
    process.exit(1);
}
if (typeof ipcInit?.statePath !== 'string' || !ipcInit.statePath) {
    console.error('[Depart Gate] Refusing to start: missing statePath from parent IPC init.');
    process.exit(1);
}
const upstreamPort = Number(ipcInit.upstreamPort);
if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    console.error('[Depart Gate] Refusing to start: invalid upstreamPort from parent IPC init.');
    process.exit(1);
}

const hosts = Array.isArray(ipcInit.hosts) ? ipcInit.hosts : [];
const quiet = Boolean(ipcInit.quiet);

gate = createGate({
    port: Number(ipcInit.port ?? 0),
    upstreamPort,
    hosts: () => hosts,
    statePath: ipcInit.statePath,
    seedStatePath: ipcInit.seedStatePath || undefined,
    dataRoot: ipcInit.dataRoot || undefined,
    proxySecret,
    tailscaleServe: Boolean(ipcInit.tailscaleServe),
    passwordMinLength: ipcInit.passwordMinLength !== undefined ? Number(ipcInit.passwordMinLength) : 12,
    ...(ipcInit.streamCheckMs !== undefined ? { streamCheckMs: Number(ipcInit.streamCheckMs) } : {}),
    log: quiet ? () => {} : (m => console.info(`[Depart Gate] ${m}`)),
});

process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.cmd === 'close') {
        void shutdown(0);
        return;
    }
    if (msg.cmd === 'admin' && typeof msg.reqId === 'string') {
        try {
            const result = await gate.adminHandle(msg.action, msg.payload || {});
            process.send({
                cmd: 'admin-result',
                reqId: msg.reqId,
                result,
                accountCount: gate.state.accounts.length,
            });
        } catch (err) {
            process.send({
                cmd: 'admin-result',
                reqId: msg.reqId,
                result: { ok: false, status: 500, error: err?.message || 'Gate admin error' },
                accountCount: gate.state.accounts.length,
            });
        }
    }
});

const boundPort = await gate.listen();
process.send({
    ready: true,
    port: boundPort,
    pid: process.pid,
    accountCount: gate.state.accounts.length,
});
