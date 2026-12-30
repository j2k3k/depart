/**
 * Shared theme, clipboard copy, code-block copy wrapper, and version/session
 * hydration helpers for standalone docs pages (`/help`, `/guide`, `/about`).
 */
import { RECONNECT_URL, readSavedAccount, watchAccountSwitch } from '../../shared/lib/account-session.js';
import { copyText } from './html.js';
import { applyDocumentTheme, colorSchemeQuery, readSavedThemePref } from './theme.js';

export function syncDocsTheme() {
    const applyTheme = () => applyDocumentTheme(readSavedThemePref(), { setBackground: true });
    applyTheme();
    colorSchemeQuery?.addEventListener?.('change', applyTheme);
    return applyTheme;
}

export async function copyWithFeedback(text, btn = null) {
    const ok = await copyText(text, { trim: true });
    if (ok && btn) {
        const prev = (btn.dataset.copyLabel ||= btn.textContent);
        clearTimeout(btn._copyTimer);
        btn.textContent = 'Copied';
        btn._copyTimer = setTimeout(() => { if (btn.isConnected) btn.textContent = prev; }, 1600);
    }
    return ok;
}

export function initCodeCopyButtons(root, {
    selector = 'pre',
    buttonClass = 'dep-chip dep-code-copy',
    ariaLabel = '',
} = {}) {
    if (!root) return;
    for (const pre of root.querySelectorAll(selector)) {
        if (pre.parentElement?.classList?.contains('dep-code-wrap')) continue;
        const wrap = document.createElement('div');
        wrap.className = 'dep-code-wrap';
        pre.parentNode.insertBefore(wrap, pre);
        wrap.appendChild(pre);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = buttonClass;
        btn.textContent = 'Copy';
        if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
        btn.addEventListener('click', () => { void copyWithFeedback(pre.textContent || '', btn); });
        wrap.appendChild(btn);
    }
}

export function applyVersionBadges(version, ids = ['aboutFooterVer']) {
    const ver = typeof version === 'string' && version.trim() ? `v${version.trim()}` : '';
    if (!ver) return;
    const doc = globalThis.document;
    if (!doc?.getElementById) return;
    for (const id of ids) {
        const el = doc.getElementById(id);
        if (el) el.textContent = ver;
    }
}

export function syncDocsSession({
    versionIds = ['aboutFooterVer'],
    watchGate = false,
    readHandle = (data) => String(data?.account?.handle || '').trim(),
} = {}) {
    let expectedHandle = watchGate ? (readSavedAccount()?.handle || '') : '';
    const onAccountChanged = () => globalThis.location?.replace?.(RECONNECT_URL);
    if (watchGate) {
        watchAccountSwitch({ getExpectedHandle: () => expectedHandle, onChanged: onAccountChanged });
    }
    const probeSession = () => fetch('/api/ping', { cache: 'no-store', credentials: 'same-origin' })
        .then((r) => {
            if (watchGate && (r.status === 401 || r.status === 403)) {
                onAccountChanged();
                return null;
            }
            return r.ok ? r.json() : null;
        })
        .then((data) => {
            if (!data) return;
            if (watchGate) {
                const liveHandle = readHandle(data);
                if (expectedHandle && liveHandle && liveHandle !== expectedHandle) {
                    onAccountChanged();
                    return;
                }
                if (liveHandle) expectedHandle = liveHandle;
            }
            applyVersionBadges(data.version, versionIds);
        })
        .catch(() => {});

    void probeSession();
    if (watchGate) {
        document.addEventListener('visibilitychange', () => { if (!document.hidden) void probeSession(); });
        window.addEventListener('pageshow', (e) => { if (e.persisted) void probeSession(); });
    }
}
