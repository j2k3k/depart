/**
 * Lightweight Node client for the pre-compiled native macOS WKWebView RPC driver.
 * Compiles tests/wk_runner.swift ONCE to tests/.cache/wk-runner (0.0s compile cost on repeat runs).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TESTS_DIR = path.resolve(HERE, '..');
const SWIFT_SRC = path.join(TESTS_DIR, 'wk_runner.swift');
const CACHE_DIR = path.join(TESTS_DIR, '.cache');
const BINARY_PATH = path.join(CACHE_DIR, 'wk-runner');

export function ensureWkRunnerBinary() {
    if (process.platform !== 'darwin') {
        throw new Error('wk-runner requires macOS (WKWebView)');
    }
    const srcMtime = fs.statSync(SWIFT_SRC).mtimeMs;
    if (fs.existsSync(BINARY_PATH)) {
        const binMtime = fs.statSync(BINARY_PATH).mtimeMs;
        if (binMtime >= srcMtime) return BINARY_PATH;
    }
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const tmpBin = `${BINARY_PATH}.tmp.${process.pid}`;
    const res = spawnSync('swiftc', [
        '-O',
        '-framework', 'AppKit',
        '-framework', 'WebKit',
        SWIFT_SRC,
        '-o', tmpBin,
    ], { encoding: 'utf8' });
    if (res.status !== 0) {
        try { fs.unlinkSync(tmpBin); } catch { /* ignore */ }
        throw new Error(`Failed to compile wk_runner.swift:\n${res.stderr || res.stdout}`);
    }
    fs.renameSync(tmpBin, BINARY_PATH);
    return BINARY_PATH;
}

export async function launchWebKit({ width = 402, height = 812 } = {}) {
    const bin = ensureWkRunnerBinary();
    const proc = spawn(bin, ['--width', String(width), '--height', String(height)], {
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

    const rl = readline.createInterface({ input: proc.stdout });
    const waiters = new Map();
    let readyResolve;
    let readyReject;
    const readyPromise = new Promise((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });

    rl.on('line', (line) => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.ready) {
            readyResolve(msg);
            return;
        }
        const cb = waiters.get(msg.id);
        if (cb) {
            waiters.delete(msg.id);
            cb.resolve(msg);
        }
    });

    proc.once('exit', (code) => {
        const err = new Error(`wk-runner exited unexpectedly (code ${code})${stderr ? `: ${stderr.trim()}` : ''}`);
        readyReject(err);
        for (const cb of waiters.values()) cb.reject(err);
        waiters.clear();
    });

    await readyPromise;

    let nextId = 1;
    function send(payload, timeoutMs = 15_000) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                waiters.delete(id);
                reject(new Error(`wk-runner command "${payload.cmd}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            waiters.set(id, {
                resolve: (msg) => {
                    clearTimeout(timer);
                    if (msg.ok === false) reject(new Error(msg.error || `wk-runner ${payload.cmd} failed`));
                    else resolve(msg);
                },
                reject: (err) => {
                    clearTimeout(timer);
                    reject(err);
                },
            });
            proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
        });
    }

    return {
        async goto(url) {
            await send({ cmd: 'goto', url });
        },
        async reload() {
            await send({ cmd: 'reload' });
        },
        async resize(w, h) {
            await send({ cmd: 'resize', width: w, height: h });
        },
        async eval(fnOrCode, arg = undefined) {
            const body = typeof fnOrCode === 'function'
                ? `const __r = await (${fnOrCode.toString()})(${JSON.stringify(arg)}); return __r === undefined ? "undefined" : JSON.stringify(__r);`
                : `const __r = await (async () => { ${fnOrCode} })(); return __r === undefined ? "undefined" : JSON.stringify(__r);`;
            const res = await send({ cmd: 'eval', js: body });
            if (res.json === undefined || res.json === 'undefined' || res.json === 'nil') return undefined;
            return JSON.parse(res.json);
        },
        async waitFor(fn, { timeoutMs = 5000, intervalMs = 20, arg = undefined, label = 'condition' } = {}) {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const val = await this.eval(fn, arg);
                if (val) return val;
                await new Promise(r => setTimeout(r, intervalMs));
            }
            throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
        },
        async errors() {
            const res = await send({ cmd: 'errors' });
            return res.errors || [];
        },
        async clearErrors() {
            await send({ cmd: 'clearErrors' });
        },
        async screenshot(filePath) {
            return send({ cmd: 'screenshot', path: filePath });
        },
        async close() {
            try { await send({ cmd: 'quit' }, 2000); } catch { /* ignore */ }
            rl.close();
            if (proc.exitCode === null) proc.kill('SIGTERM');
        },
    };
}
