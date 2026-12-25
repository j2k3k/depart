/**
 * Depart Gate offline wake & iOS PWA network recovery (SW ?fresh= rescue + sandboxed iframe probe).
 */
import {
    RECONNECT_URL,
    fetchGateStatus,
    validGateStatus,
} from '../../../shared/lib/account-session.js';
import { API } from './rpc.js';
import { LOGO_SVG, mount } from './dom.js';

export function gateStatus({ attempt = 0, fresh = false, signal = null } = {}) {
    return fetchGateStatus({ attempt, fresh, signal, timeoutMs: 4000 });
}

export function registerOfflineWorker() {
    try {
        if (window.isSecureContext && 'serviceWorker' in navigator) {
            navigator.serviceWorker.register(`${API}/sw.js`, { scope: '/' }).catch(() => {});
        }
    } catch { /* unsupported */ }
}

function workerGateCheck(signal) {
    if (!navigator.serviceWorker?.controller || typeof MessageChannel === 'undefined') {
        return Promise.resolve('none');
    }
    return new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        const finish = (value) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            try { port1.close(); } catch { /* ignore */ }
            resolve(value);
        };
        const onAbort = () => finish('aborted');
        const timer = setTimeout(() => finish('silent'), 2300);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) { finish('aborted'); return; }
        port1.onmessage = ({ data }) => finish(
            ['reachable', 'timeout', 'network', 'unexpected'].includes(data) ? data : 'unexpected',
        );
        try {
            navigator.serviceWorker.controller.postMessage('depart-check-gate', [port2]);
        } catch {
            try { port2.close(); } catch { /* ignore */ }
            finish('silent');
        }
    });
}

// On suspended iOS PWAs, navigation can still reach the host after window.fetch and SW both fail.
// Open ONLY the fixed same-origin JSON status endpoint in a script-disabled iframe to test reachability.
function probeGateIframe(attempt, signal) {
    if (!window.isSecureContext || typeof document === 'undefined' || !document.body) {
        return Promise.resolve(false);
    }
    return new Promise((resolve) => {
        const frame = document.createElement('iframe');
        const url = new URL(`${API}/status?reopen=${attempt}`, location.origin);
        frame.hidden = true;
        frame.tabIndex = -1;
        frame.setAttribute('aria-hidden', 'true');
        frame.setAttribute('sandbox', 'allow-same-origin');
        frame.referrerPolicy = 'no-referrer';
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
            frame.onload = frame.onerror = null;
            frame.remove();
            resolve(ok);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(cancel, 3500);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) { cancel(); return; }
        frame.onerror = cancel;
        frame.onload = () => {
            try {
                const win = frame.contentWindow;
                if (!win || win.location.href !== url.href || win.document.contentType !== 'application/json') {
                    return finish(false);
                }
                const parsed = JSON.parse(win.document.body?.textContent || '');
                finish(validGateStatus(parsed));
            } catch {
                finish(false);
            }
        };
        frame.src = url.href;
        document.body.appendChild(frame);
    });
}

async function probeGateWithRecovery(attempt, { manual = false, failures = 0, signal = null } = {}) {
    const direct = await gateStatus({ attempt, signal }).catch(() => null);
    if (direct) return { status: direct, needsReload: false };
    if (signal?.aborted) return { status: null, needsReload: false };

    const sw = await workerGateCheck(signal);
    if (signal?.aborted) return { status: null, needsReload: false };
    if (sw === 'reachable') {
        const rescued = await gateStatus({ attempt, fresh: true, signal }).catch(() => null);
        if (rescued) return { status: rescued, needsReload: false };
        if (signal?.aborted) return { status: null, needsReload: false };
        return { status: null, needsReload: true };
    }

    if (manual || failures >= 1) {
        const reachable = await probeGateIframe(attempt, signal);
        if (reachable && !signal?.aborted) return { status: null, needsReload: true };
    }
    return { status: null, needsReload: false };
}

export async function waitForGate() {
    let root = null;
    let btn = null;
    let msg = null;
    let failures = 0;
    let attempt = 0;
    let activeCtl = null;
    let manualQueued = false;
    let wakeWait = null;

    const triggerManualCheck = () => {
        manualQueued = true;
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Checking…';
        }
        if (msg) {
            msg.className = 'dgate_msg';
            msg.textContent = 'Checking host connection…';
        }
        if (activeCtl) activeCtl.abort();
        if (wakeWait) wakeWait();
    };

    const ensureOverlay = () => {
        if (root) return;
        root = mount(`
            ${LOGO_SVG}
            <h1>Can't reach the host</h1>
            <p>Checking again automatically. Make sure the host computer is awake and Tailscale is connected.</p>
            <button type="button" class="dgate_btn dgate_primary" data-go="retry">Check again</button>
            <button type="button" class="dgate_btn dgate_secondary" data-go="reload">Reload app</button>
            <div class="dgate_msg" role="status"></div>`);
        btn = root.querySelector('[data-go="retry"]');
        msg = root.querySelector('.dgate_msg');
        btn.addEventListener('click', triggerManualCheck);
        root.querySelector('[data-go="reload"]').addEventListener('click', () => {
            if (msg) {
                msg.className = 'dgate_msg ok';
                msg.textContent = 'Reloading Depart…';
            }
            location.replace(RECONNECT_URL);
        });
    };

    for (;;) {
        if (!document.hidden) {
            const isManual = manualQueued;
            manualQueued = false;
            if (isManual && btn) {
                btn.disabled = true;
                btn.textContent = 'Checking…';
            }
            const ctl = new AbortController();
            activeCtl = ctl;
            const res = await probeGateWithRecovery(++attempt, { manual: isManual, failures, signal: ctl.signal });
            if (activeCtl === ctl) activeCtl = null;

            if (res.status) {
                root?.remove();
                return res.status;
            }
            if (res.needsReload && !document.hidden) {
                ensureOverlay();
                if (msg) {
                    msg.className = 'dgate_msg ok';
                    msg.textContent = 'Host is back online — reconnecting…';
                }
                location.replace(RECONNECT_URL);
                await new Promise(resolve => setTimeout(resolve, 5000));
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = 'Check again';
                }
                continue;
            }
            if (manualQueued) continue;

            failures++;
            if (failures === 1) ensureOverlay();
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Check again';
            }
            if (isManual && msg) {
                msg.className = 'dgate_msg';
                msg.textContent = 'Still can\'t reach the host. Check Tailscale, or tap Reload app.';
            }
        }
        await new Promise((resolve) => {
            let settled = false;
            let timer = 0;
            const wake = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                window.removeEventListener('online', wake);
                window.removeEventListener('focus', wake);
                window.removeEventListener('pageshow', wake);
                document.removeEventListener('visibilitychange', wake);
                if (wakeWait === wake) wakeWait = null;
                resolve();
            };
            wakeWait = wake;
            window.addEventListener('online', wake);
            window.addEventListener('focus', wake);
            window.addEventListener('pageshow', wake);
            document.addEventListener('visibilitychange', wake);
            if (!document.hidden) {
                timer = setTimeout(wake, failures < 2 ? 900 : 4000);
            }
            if (manualQueued) wake();
        });
    }
}
