/**
 * Depart Gate host bridge: uniform `GateHandle` over both isolated `separateProcess: true`
 * child IPC and in-process `createGate()` execution.
 *
 * Eliminates `DEPART_GATE_*` env vars, duplicate `resolveConfig()` in `standalone.mjs`,
 * orphaned child processes on startup timeout, silent mid-run crashes, and `state.json`
 * disk polling in `server/app.mjs`.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORTS } from '../config.mjs';
import { minimalChildEnv, safeKill } from '../platform.mjs';
import { createGate } from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STANDALONE_ENTRY = path.join(HERE, 'standalone.mjs');
const STARTUP_TIMEOUT_MS = 5000;
const ADMIN_TIMEOUT_MS = 15000;
const SHUTDOWN_TIMEOUT_MS = 3000;

export async function startGateBridge({
    gateCfg = {},
    upstreamPort,
    dataRoot,
    proxySecret,
    log = () => {},
    quiet = false,
    onCrash = null,
}) {
    const hostsFn = typeof gateCfg.hosts === 'function' ? gateCfg.hosts : null;
    const hostsList = hostsFn ? hostsFn() : (Array.isArray(gateCfg.hosts) ? gateCfg.hosts : []);
    const statePath = gateCfg.statePath || path.join(dataRoot, '_depart-gate', 'state.json');
    const port = gateCfg.port ?? DEFAULT_PORTS.gate;
    const tailscaleServe = Boolean(gateCfg.tailscaleServe);
    const passwordMinLength = gateCfg.passwordMinLength ?? 12;

    if (!gateCfg.separateProcess) {
        const gate = createGate({
            port,
            upstreamPort,
            hosts: hostsFn || (() => hostsList),
            statePath,
            seedStatePath: gateCfg.seedStatePath,
            dataRoot,
            proxySecret,
            tailscaleServe,
            passwordMinLength,
            ...(typeof gateCfg.now === 'function' ? { now: gateCfg.now } : {}),
            ...(gateCfg.streamCheckMs !== undefined ? { streamCheckMs: gateCfg.streamCheckMs } : {}),
            log: gateCfg.log || log,
        });
        const boundPort = await gate.listen();
        return {
            port: boundPort,
            pid: null,
            separateProcess: false,
            get accountCount() { return gate.state.accounts.length; },
            get multiAccount() { return gate.state.accounts.length > 1; },
            adminHandle: gate.adminHandle,
            close: gate.close,
            server: gate.server,
            store: gate.store,
            get state() { return gate.state; },
        };
    }

    const child = fork(STANDALONE_ENTRY, [], { env: minimalChildEnv(), stdio: 'inherit' });
    const pendingAdmin = new Map();
    const childExited = () => child.exitCode !== null || child.signalCode !== null;
    let accountCount = 1;
    let closing = false;
    let readySettled = false;

    child.on('error', (err) => {
        if (!closing) log(`Dedicated Gate IPC error: ${err?.message || 'Error'}`);
    });

    child.on('message', (msg) => {
        if (msg?.cmd === 'admin-result' && typeof msg.reqId === 'string') {
            if (Number.isInteger(msg.accountCount)) accountCount = msg.accountCount;
            const pending = pendingAdmin.get(msg.reqId);
            if (pending) {
                pendingAdmin.delete(msg.reqId);
                clearTimeout(pending.timer);
                pending.resolve(msg.result);
            }
        }
    });

    child.on('exit', (code, signal) => {
        for (const [reqId, pending] of pendingAdmin) {
            clearTimeout(pending.timer);
            pendingAdmin.delete(reqId);
            pending.reject(new Error('Gate process exited'));
        }
        if (readySettled && !closing) {
            log(`Dedicated Gate process exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
            try { onCrash?.({ code, signal }); } catch { /* ignore */ }
        }
    });

    const terminateOrphan = () => {
        safeKill(child, 'SIGTERM');
        const forceTimer = setTimeout(() => safeKill(child, 'SIGKILL'), 1000);
        forceTimer.unref?.();
    };

    const info = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.off('message', onReady);
            child.off('exit', onEarlyExit);
            terminateOrphan();
            reject(new Error('Dedicated Gate process timed out on startup'));
        }, STARTUP_TIMEOUT_MS);
        const onReady = (msg) => {
            if (msg?.ready) {
                clearTimeout(timer);
                child.off('message', onReady);
                child.off('exit', onEarlyExit);
                readySettled = true;
                if (Number.isInteger(msg.accountCount)) accountCount = msg.accountCount;
                resolve(msg);
            }
        };
        const onEarlyExit = (code) => {
            clearTimeout(timer);
            child.off('message', onReady);
            reject(new Error(`Dedicated Gate process exited early (code ${code})`));
        };
        child.on('message', onReady);
        child.once('exit', onEarlyExit);
        try {
            const resolvedPasswordMinLength = typeof gateCfg.passwordMinLength === 'function'
                ? gateCfg.passwordMinLength()
                : gateCfg.passwordMinLength;
            child.send({
                cmd: 'init',
                port,
                upstreamPort,
                hosts: hostsList,
                statePath,
                seedStatePath: gateCfg.seedStatePath || '',
                dataRoot,
                proxySecret,
                tailscaleServe,
                passwordMinLength: resolvedPasswordMinLength ?? 12,
                quiet: Boolean(quiet),
                ...(gateCfg.streamCheckMs !== undefined ? { streamCheckMs: gateCfg.streamCheckMs } : {}),
            });
        } catch (err) {
            clearTimeout(timer);
            child.off('message', onReady);
            child.off('exit', onEarlyExit);
            terminateOrphan();
            reject(err);
        }
    });

    return {
        pid: info.pid,
        port: info.port,
        separateProcess: true,
        get accountCount() { return accountCount; },
        get multiAccount() { return accountCount > 1; },
        adminHandle(action, payload = {}) {
            return new Promise((resolve, reject) => {
                if (childExited() || !child.connected) {
                    return reject(new Error('Gate process is not connected'));
                }
                const reqId = crypto.randomBytes(8).toString('hex');
                const timer = setTimeout(() => {
                    pendingAdmin.delete(reqId);
                    reject(new Error('Gate admin request timed out'));
                }, ADMIN_TIMEOUT_MS);
                timer.unref?.();
                pendingAdmin.set(reqId, { resolve, reject, timer });
                try {
                    child.send({ cmd: 'admin', reqId, action, payload });
                } catch (err) {
                    clearTimeout(timer);
                    pendingAdmin.delete(reqId);
                    reject(err);
                }
            });
        },
        close() {
            closing = true;
            return new Promise((resolve) => {
                if (childExited()) return resolve();
                let done = false;
                let forceTimer = null;
                const finish = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(killTimer);
                    clearTimeout(forceTimer);
                    resolve();
                };
                const killTimer = setTimeout(() => {
                    safeKill(child, 'SIGKILL');
                    forceTimer = setTimeout(finish, 1000);
                    forceTimer.unref?.();
                }, SHUTDOWN_TIMEOUT_MS);
                killTimer.unref?.();
                child.once('exit', finish);
                if (child.connected) {
                    try { child.send({ cmd: 'close' }); } catch { safeKill(child, 'SIGTERM'); }
                } else {
                    safeKill(child, 'SIGTERM');
                }
            });
        },
    };
}
