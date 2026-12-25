/**
 * Unified Cross-OS Real Browser E2E Driver for Depart.
 *
 * Exposes a single interface `{ goto, reload, resize, setDevice, eval, waitFor, errors, clearErrors, screenshot, close }`
 * backed by:
 *   - Native macOS WKWebView (`tests/lib/wk.mjs`) for real Apple Safari/WebKit testing on macOS
 *   - Headless Chrome/Chromium/Edge via built-in Node WebSocket CDP on macOS, Linux, and Windows
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findInPath } from '../../server/platform.mjs';
import { launchWebKit } from './wk.mjs';

export { launchWebKit };

export function detectChromeBinary() {
    if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
    const candidates = process.platform === 'win32'
        ? [
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
        : process.platform === 'darwin'
            ? [
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                '/Applications/Chromium.app/Contents/MacOS/Chromium',
                '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
                '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            ]
            : [
                '/usr/bin/google-chrome',
                '/usr/bin/google-chrome-stable',
                '/usr/bin/chromium',
                '/usr/bin/chromium-browser',
                '/usr/bin/microsoft-edge',
            ];
    const hit = candidates.find(p => p && fs.existsSync(p));
    if (hit) return hit;
    return findInPath(process.platform === 'win32'
        ? ['chrome.exe', 'msedge.exe']
        : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']);
}

export function resolveBrowserEngine(requested = process.env.DEPART_E2E_ENGINE || 'auto') {
    const req = String(requested || 'auto').toLowerCase();
    if (req === 'webkit') {
        return process.platform === 'darwin' ? 'webkit' : '';
    }
    if (req === 'chrome' || req === 'chromium' || req === 'cdp') {
        return detectChromeBinary() ? 'chrome' : '';
    }
    // auto: prefer real WebKit on macOS, Chrome/Edge CDP everywhere else (or macOS fallback)
    if (process.platform === 'darwin') return 'webkit';
    return detectChromeBinary() ? 'chrome' : '';
}

export async function launchChrome({ width = 402, height = 812, mobile = false, dpr = 2, touch = false } = {}) {
    const chromeBin = detectChromeBinary();
    if (!chromeBin) {
        throw new Error('No Chrome, Chromium, or Edge binary found (set CHROME_BIN to override).');
    }
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-chrome-profile-'));
    const proc = spawn(chromeBin, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--autoplay-policy=no-user-gesture-required',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    const wsUrl = await new Promise((resolve, reject) => {
        let stderr = '';
        const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${stderr.slice(0, 400)}`)), 12_000);
        proc.stderr.on('data', chunk => {
            stderr += chunk.toString('utf8');
            const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (m) {
                clearTimeout(timer);
                resolve(m[1]);
            }
        });
        proc.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
        });
    });

    const portMatch = wsUrl.match(/:(\d+)\//);
    const debugPort = Number(portMatch[1]);
    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const pageTarget = targets.find(t => t.type === 'page') || targets[0];
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const errors = [];
    const loadWaiters = [];

    function cdp(method, params = {}) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`CDP ${method} timed out`));
            }, 15_000);
            pending.set(id, {
                resolve: (r) => { clearTimeout(timer); resolve(r); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            });
            ws.send(JSON.stringify({ id, method, params }));
        });
    }

    ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
            return;
        }
        if (msg.method === 'Page.loadEventFired') {
            while (loadWaiters.length) loadWaiters.shift()();
        } else if (msg.method === 'Page.javascriptDialogOpening') {
            // Match wk_runner.swift auto-confirm behavior for confirm()/alert()/prompt()
            void cdp('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        } else if (msg.method === 'Runtime.exceptionThrown') {
            errors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
            errors.push((msg.params.args || []).map(a => a.value || a.description || '').join(' ') || 'Console error');
        } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
            errors.push(msg.params.entry.text || 'Browser log error');
        }
    });

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Log.enable');

    const driver = {
        engine: 'chrome',
        async setDevice({ width: w, height: h, mobile: isMobile = false, dpr: scale = 2, touch: isTouch = false }) {
            await cdp('Emulation.setDeviceMetricsOverride', {
                width: w,
                height: h,
                deviceScaleFactor: scale,
                mobile: isMobile,
                screenWidth: w,
                screenHeight: h,
            });
            await cdp('Emulation.setTouchEmulationEnabled', isTouch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
            await cdp('Emulation.setEmitTouchEventsForMouse', { enabled: false });
        },
        async resize(w, h) {
            const isMobile = w <= 900 && Math.min(w, h) <= 500;
            await this.setDevice({ width: w, height: h, mobile: isMobile, dpr: isMobile ? 2 : 1, touch: isMobile });
            await cdp('Runtime.evaluate', {
                expression: 'new Promise(r => { window.dispatchEvent(new Event("resize")); requestAnimationFrame(() => requestAnimationFrame(r)); })',
                awaitPromise: true,
            });
        },
        async goto(url) {
            const loaded = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`Chrome goto timed out: ${url}`)), 12_000);
                loadWaiters.push(() => { clearTimeout(timer); resolve(); });
            });
            await cdp('Page.navigate', { url });
            await loaded;
        },
        async reload() {
            const loaded = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Chrome reload timed out')), 12_000);
                loadWaiters.push(() => { clearTimeout(timer); resolve(); });
            });
            await cdp('Page.reload', {});
            await loaded;
        },
        async eval(fnOrCode, arg = undefined) {
            const expr = typeof fnOrCode === 'function'
                ? `(${fnOrCode.toString()})(${JSON.stringify(arg)})`
                : `(async () => { ${fnOrCode} })()`;
            const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
            if (res.exceptionDetails) {
                throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval failed');
            }
            return res.result?.value;
        },
        async waitFor(fn, { timeoutMs = 5000, intervalMs = 20, arg = undefined, label = 'condition' } = {}) {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const ok = await this.eval(fn, arg);
                if (ok) return ok;
                await new Promise(r => setTimeout(r, intervalMs));
            }
            throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
        },
        async screenshot(filePath) {
            const res = await cdp('Page.captureScreenshot', { format: 'png' });
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, Buffer.from(res.data, 'base64'));
        },
        errors: async () => [...errors],
        clearErrors: async () => { errors.length = 0; },
        async close() {
            try { ws.close(); } catch { /* ignore */ }
            if (proc.exitCode === null) proc.kill('SIGKILL');
            try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ }
        },
    };

    await driver.setDevice({ width, height, mobile, dpr, touch });
    return driver;
}

export async function launchBrowser({ engine = process.env.DEPART_E2E_ENGINE || 'auto', width = 402, height = 812 } = {}) {
    const resolved = resolveBrowserEngine(engine);
    if (!resolved) {
        throw new Error(`No supported browser engine available for E2E (requested: ${engine}, platform: ${process.platform})`);
    }
    if (resolved === 'webkit') {
        const wk = await launchWebKit({ width, height });
        return { engine: 'webkit', ...wk };
    }
    const isMobile = width <= 900 && Math.min(width, height) <= 500;
    return launchChrome({ width, height, mobile: isMobile, dpr: isMobile ? 2 : 1, touch: isMobile });
}
