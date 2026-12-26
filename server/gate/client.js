// Depart Gate Client Facade (served at /__gate/client.js).
// Lazily imports modular screens from /__gate/ui/screens/* so in-app lockScreen
// never downloads standalone settings UI.
import { RECONNECT_URL, writeSavedAccount } from '../../shared/lib/account-session.js';
import { API } from './ui/rpc.js';
import { LOGO_SVG, esc, activeGateTheme, applyStandaloneTheme, mount } from './ui/dom.js';
import { gateStatus, registerOfflineWorker, waitForGate } from './ui/recovery.js';

export { gateStatus, registerOfflineWorker };

let lockPromise = null;

function detachGateOverlay(el) {
    const active = globalThis.document?.activeElement;
    if (active && el?.contains?.(active)) {
        try { active.blur?.(); } catch { /* ignore */ }
    }
    el?.remove?.();
}

/**
 * Displays the full-screen Gate lock overlay until unlocked.
 * Resolves with the unlocked account descriptor `{ username, handle, role }` (or `status.account`).
 */
export function lockScreen(confirmed) {
    if (lockPromise) return lockPromise;
    registerOfflineWorker();
    const state = confirmed?.gate === true && confirmed.locked === true
        ? Promise.resolve(confirmed)
        : waitForGate();
    lockPromise = state.then(async (status) => {
        if (!status.locked) {
            if (status.account?.handle) writeSavedAccount(status.account);
            return status.account || null;
        }
        const { unlockScreen } = await import('./ui/screens/unlock.js');
        return new Promise((resolve) => {
            unlockScreen({
                setup: !!status.setup,
                password: status.password === true,
                hasPasskeys: status.hasPasskeys !== false,
                expandPassword: Boolean(status.password === true && status.hasPasskeys === false),
                host: location.hostname,
                auto: false,
                onUnlocked: (el, accountInfo) => {
                    detachGateOverlay(el);
                    resolve(accountInfo || null);
                },
            });
        });
    }).finally(() => { lockPromise = null; });
    return lockPromise;
}

export async function confirmFresh(subtitle = 'Confirm your passkey or password to continue.') {
    const status = await gateStatus().catch(() => null);
    if (!status || status.gate !== true) return true;
    const { unlockScreen } = await import('./ui/screens/unlock.js');
    return new Promise((resolve) => {
        unlockScreen({
            setup: false,
            password: status.password === true,
            hasPasskeys: status.hasPasskeys !== false,
            expandPassword: Boolean(status.password === true && status.hasPasskeys === false),
            host: location.hostname,
            auto: false,
            heading: 'Confirm your identity',
            subtitle,
            onCancel: (el) => {
                detachGateOverlay(el);
                resolve(false);
            },
            onUnlocked: (el, accountInfo) => {
                detachGateOverlay(el);
                resolve(accountInfo || true);
            },
        });
    });
}

export async function startPage(data) {
    applyStandaloneTheme(activeGateTheme());
    if (data.view === 'offline' || data.view === 'settings') registerOfflineWorker();
    if (data.view === 'offline') {
        const root = mount(`
            ${LOGO_SVG}
            <h1>Can't reach Depart</h1>
            <p>${esc(data.message || 'Depart isn\'t answering on the host.')}</p>
            <button type="button" class="dgate_btn dgate_primary" data-go="retry">Try again</button>`);
        root.querySelector('[data-go="retry"]').addEventListener('click', () => { location.replace(RECONNECT_URL); });
        return;
    }
    if (data.view === 'unlock') {
        const { unlockScreen } = await import('./ui/screens/unlock.js');
        unlockScreen({
            setup: !!data.setup,
            password: data.password === true,
            hasPasskeys: data.hasPasskeys !== false,
            expandPassword: data.expandPassword === true,
            host: data.host || location.hostname,
            auto: true,
            onUnlocked: () => {
                location.replace(location.pathname.startsWith(API) || location.pathname === '/' ? RECONNECT_URL : location.href);
            },
        });
        return;
    }
    if (data.view === 'pair') {
        const { pairScreen } = await import('./ui/screens/pair.js');
        pairScreen({
            hasPasskeys: !!data.hasPasskeys,
            host: data.host || location.hostname,
            idleMinutes: data.idleMinutes || 20,
            initialCode: location.hash || '',
        });
        return;
    }
    if (data.view === 'setup') {
        const { setupScreen } = await import('./ui/screens/setup.js');
        setupScreen({
            idleMinutes: data.idleMinutes || 20,
            username: data.username || '',
            handle: data.handle || '',
            role: data.role || 'member',
            hasPasskey: (Number(data.passkeys) || 0) > 0,
            hasPassword: Boolean(data.hasPassword),
            passwordMinLength: Number(data.passwordMinLength) || 12,
        });
        return;
    }
    if (data.view === 'settings') {
        if (data.handle) writeSavedAccount({ username: data.username, handle: data.handle, role: data.role });
        const { settingsScreen } = await import('./ui/screens/settings.js');
        settingsScreen(data);
    }
}
