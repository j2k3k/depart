/**
 * Standalone /about page theme sync & version hydration (CSP script-src 'self' compliant).
 */
import { applyDocumentTheme, colorSchemeQuery, readSavedThemePref } from './theme.js';

function applyTheme() {
    applyDocumentTheme(readSavedThemePref(), { setBackground: true });
}

applyTheme();
colorSchemeQuery?.addEventListener?.('change', applyTheme);

fetch('/api/ping', { cache: 'no-store', credentials: 'same-origin' })
    .then(r => (r.ok ? r.json() : null))
    .then((data) => {
        const ver = typeof data?.version === 'string' && data.version.trim() ? `v${data.version.trim()}` : '';
        if (!ver) return;
        const badge = document.getElementById('aboutVersion');
        const foot = document.getElementById('aboutFooterVer');
        if (badge) badge.textContent = ver;
        if (foot) foot.textContent = ver;
    })
    .catch(() => {});
