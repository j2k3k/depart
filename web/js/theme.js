/**
 * Shared PWA theme resolution & document sync (used by web/js/app.js and web/js/about.js).
 */
import {
    THEME_STORAGE_KEY,
    THEME_META_COLORS,
    VALID_THEME_PREFS,
    resolveThemePref,
} from '../../shared/lib/theme-tokens.js';

const VALID_THEMES = new Set(VALID_THEME_PREFS);

export const colorSchemeQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: light)')
    : null;

export function readSavedThemePref() {
    try {
        const saved = localStorage.getItem(THEME_STORAGE_KEY);
        if (VALID_THEMES.has(saved)) return saved;
    } catch { /* ignore storage errors */ }
    return 'default';
}

export function writeSavedThemePref(pref) {
    try {
        localStorage.setItem(THEME_STORAGE_KEY, VALID_THEMES.has(pref) ? pref : 'default');
    } catch { /* ignore storage errors */ }
}

export function applyDocumentTheme(pref, { appEl = null, setBackground = false } = {}) {
    const resolved = resolveThemePref(pref, Boolean(colorSchemeQuery?.matches));
    document.documentElement.dataset.theme = resolved;
    if (appEl) appEl.dataset.theme = resolved;
    const bg = THEME_META_COLORS[resolved] || THEME_META_COLORS.default;
    if (setBackground) document.documentElement.style.backgroundColor = bg;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
    return resolved;
}
