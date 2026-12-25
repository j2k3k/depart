/**
 * Single source of truth for Depart's 5 themes across the PWA (`web/js/theme.js`),
 * Gate unlock/settings screens (`server/gate/themes.mjs`, `server/gate/page.html`),
 * and offline Service Worker (`server/gate/sw.js`).
 */

export const THEME_STORAGE_KEY = 'depart_theme';

export const THEME_IDS = Object.freeze(['default', 'dark', 'grimoire', 'chronicle', 'light']);
export const VALID_THEME_PREFS = Object.freeze([...THEME_IDS, 'auto']);

export const THEME_HEADING_SERIF = '"Iowan Old Style",Georgia,"Palatino Linotype",serif';
export const THEME_HEADING_SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif";

/**
 * Canonical color palettes for all 5 themes matching `web/style.css` exact WCAG-audited values.
 * Used by Depart Gate (`server/gate/themes.mjs`) to stay in sync with the main PWA.
 */
export const THEME_PALETTES = Object.freeze({
    default: Object.freeze({
        bgColor: '#030914',
        bg: '#030914',
        surface: '#08152f',
        surface2: '#112448',
        text: '#fbf7ec',
        prose: '#f3ead1',
        muted: 'rgba(251, 247, 236, 0.68)',
        accent: '#e3bc6a',
        border: 'rgba(201, 161, 74, 0.24)',
        tryColor: '#9cb88f',
        danger: '#f2a097',
        headingFont: THEME_HEADING_SERIF,
        headingTrack: '0.01em',
        colorScheme: 'dark',
    }),
    dark: Object.freeze({
        bgColor: '#0c1316',
        bg: '#040407',
        surface: '#0c1114',
        surface2: '#191f23',
        text: '#e8edee',
        prose: '#e0e2e5',
        muted: '#a8b4b9',
        accent: '#6ccbb7',
        border: '#293236',
        tryColor: '#f0b86e',
        danger: '#ffb4a8',
        headingFont: THEME_HEADING_SANS,
        headingTrack: 'normal',
        colorScheme: 'dark',
    }),
    grimoire: Object.freeze({
        bgColor: '#18110b',
        bg: '#0c0906',
        surface: '#17110b',
        surface2: '#241b12',
        text: '#efe4cf',
        prose: '#e5d8bf',
        muted: '#b9a78e',
        accent: '#d9a04e',
        border: '#3a2c1d',
        tryColor: '#b49ee8',
        danger: '#e99184',
        headingFont: THEME_HEADING_SERIF,
        headingTrack: '0.01em',
        colorScheme: 'dark',
    }),
    chronicle: Object.freeze({
        bgColor: '#e8dbc0',
        bg: '#dfd1b0',
        surface: '#f5edda',
        surface2: '#e6d7b7',
        text: '#241a10',
        prose: '#2b1f14',
        muted: '#53422e',
        accent: '#61360b',
        border: '#c5b18c',
        tryColor: '#4d3e7c',
        danger: '#841d15',
        headingFont: THEME_HEADING_SERIF,
        headingTrack: '0.01em',
        colorScheme: 'light',
    }),
    light: Object.freeze({
        bgColor: '#eef2f5',
        bg: '#f2f5f7',
        surface: '#ffffff',
        surface2: '#e9eff3',
        text: '#151c22',
        prose: '#1d252c',
        muted: '#475561',
        accent: '#0b5f54',
        border: '#ced7df',
        tryColor: '#7f4704',
        danger: '#a42018',
        headingFont: THEME_HEADING_SANS,
        headingTrack: 'normal',
        colorScheme: 'light',
    }),
});

export const THEME_META_COLORS = Object.freeze(
    Object.fromEntries(THEME_IDS.map(id => [id, THEME_PALETTES[id].bgColor])),
);

export function resolveThemePref(pref, prefersLight = false) {
    if (THEME_IDS.includes(pref)) return pref;
    if (pref === 'auto') return prefersLight ? 'light' : 'default';
    return 'default';
}

/**
 * Returns the oriented physical screen height for full-width iOS/iPadOS standalone PWAs
 * (`black-translucent` + `viewport-fit=cover`) when `safeTop > 0`, or `0` otherwise.
 * Shared across `web/js/viewport.js` and `server/gate/ui/dom.js`.
 */
export function readIosStandaloneScreenHeight(win, safeTop = 0) {
    if (!win || win.navigator?.standalone !== true || !(safeTop > 0) || !win.screen) return 0;
    const sw = Number(win.screen.width) || 0;
    const sh = Number(win.screen.height) || 0;
    const iw = Number(win.innerWidth) || 0;
    const ih = Number(win.innerHeight) || 0;
    if (!sw || !sh || !iw || !ih) return 0;
    const isLandscape = iw > ih;
    const orientedW = isLandscape ? Math.max(sw, sh) : Math.min(sw, sh);
    const orientedH = isLandscape ? Math.min(sw, sh) : Math.max(sw, sh);
    return Math.abs(iw - orientedW) <= 4 ? orientedH : 0;
}
