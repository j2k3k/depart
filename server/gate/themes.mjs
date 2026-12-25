/**
 * Single-source theme palette, shared core Gate CSS, theme boot script, & brand SVG
 * definitions for Depart Gate (`ui/gate.css`, `assets.mjs`, `page.html`, and `sw.js`).
 * Inlined at HTTP serve time so `sw.js` requires zero network or module imports offline.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './crypto-utils.mjs';
import {
    THEME_IDS,
    THEME_META_COLORS,
    THEME_PALETTES,
    THEME_STORAGE_KEY,
} from '../../shared/lib/theme-tokens.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICON_SVG_PATH = path.resolve(HERE, '../../web/icons/icon.svg');

const chevron = (hexNoHash) => `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8'%3E%3Cpath d='M1 1l5 5 5-5' fill='none' stroke='%23${hexNoHash}' stroke-width='1.5'/%3E%3C/svg%3E")`;
const hexNoHash = (hex) => String(hex || '').replace(/^#/, '');

function loadGateLogoSvg() {
    const raw = fs.readFileSync(ICON_SVG_PATH, 'utf8');
    return raw
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\s+/g, ' ')
        .replace(/>\s+</g, '><')
        .trim()
        .replace(/\bwidth="[^"]*"\s+height="[^"]*"/, 'width="84" height="84"')
        .replace(/'/g, '&#39;');
}

export const GATE_LOGO_SVG = loadGateLogoSvg();

const GATE_THEME_EXTRAS = {
    default: {
        bg: 'radial-gradient(circle at 50% 36%,rgba(201,161,74,.14),transparent 28rem),radial-gradient(circle at 8% 78%,rgba(122,143,111,.07),transparent 24rem),linear-gradient(180deg,#030914 0%,#06122a 56%,#040d1d 100%)',
        list: 'rgba(251,247,236,.84)',
        logoBorder: 'rgba(227,188,106,.42)',
        logoShadow: '0 14px 34px rgba(0,0,0,.55),0 0 24px rgba(201,161,74,.14)',
        primaryBg: 'rgba(201,161,74,.20)',
        primaryBorder: 'rgba(227,188,106,.48)',
        primaryActive: 'rgba(201,161,74,.32)',
        secBg: 'rgba(251,247,236,.05)',
        secBorder: 'rgba(201,161,74,.28)',
        secActive: 'rgba(251,247,236,.11)',
        ok: THEME_PALETTES.default.tryColor,
        selectBorder: 'rgba(201,161,74,.28)',
        chevronStroke: hexNoHash(THEME_PALETTES.default.accent),
    },
    dark: {
        bg: 'linear-gradient(160deg,#0c1316 0%,#06080a 54%,#040407 90%)',
        headingTrack: '-.015em',
        logoBorder: 'rgba(108,203,183,.38)',
        logoShadow: '0 14px 34px rgba(0,0,0,.55)',
        primaryBg: 'rgba(83,191,170,.16)',
        primaryBorder: 'rgba(108,203,183,.42)',
        primaryText: '#80d6c4',
        primaryActive: 'rgba(83,191,170,.28)',
        secBg: 'rgba(255,255,255,.04)',
        secActive: 'rgba(255,255,255,.09)',
        chevronStroke: hexNoHash(THEME_PALETTES.dark.muted),
    },
    grimoire: {
        bg: 'radial-gradient(ellipse at 50% 0%,#1d150d 0%,#130e09 55%,#0b0805 100%)',
        logoBorder: 'rgba(217,160,78,.42)',
        logoShadow: '0 14px 34px rgba(0,0,0,.58),0 0 22px rgba(217,160,78,.12)',
        primaryBg: 'rgba(217,160,78,.18)',
        primaryBorder: 'rgba(217,160,78,.46)',
        primaryActive: 'rgba(217,160,78,.30)',
        secBg: 'rgba(242,214,166,.05)',
        secActive: 'rgba(242,214,166,.10)',
        chevronStroke: hexNoHash(THEME_PALETTES.grimoire.accent),
    },
    chronicle: {
        bg: 'radial-gradient(ellipse at 50% 0%,#f3ead4 0%,#eadcc0 56%,#decfa9 100%)',
        logoBorder: 'rgba(130,77,19,.44)',
        logoShadow: '0 10px 26px rgba(56,39,18,.22)',
        primaryBg: 'rgba(130,77,19,.14)',
        primaryBorder: 'rgba(130,77,19,.44)',
        primaryActive: 'rgba(130,77,19,.24)',
        secBg: 'rgba(245,237,218,.82)',
        secActive: THEME_PALETTES.chronicle.surface2,
        ok: THEME_PALETTES.chronicle.tryColor,
        chevronStroke: hexNoHash(THEME_PALETTES.chronicle.muted),
    },
    light: {
        bg: 'linear-gradient(160deg,#eef2f5 0%,#f6f8fa 52%,#f1f4f7 100%)',
        headingTrack: '-.015em',
        logoBorder: 'rgba(18,120,106,.34)',
        logoShadow: '0 10px 26px rgba(15,23,32,.16)',
        primaryBg: 'rgba(18,120,106,.12)',
        primaryBorder: 'rgba(18,120,106,.42)',
        primaryActive: 'rgba(18,120,106,.22)',
        secBg: THEME_PALETTES.light.surface,
        secActive: THEME_PALETTES.light.surface2,
        chevronStroke: hexNoHash(THEME_PALETTES.light.muted),
    },
};

export const GATE_THEMES = Object.freeze(Object.fromEntries(
    THEME_IDS.map((id) => {
        const p = THEME_PALETTES[id];
        return [id, Object.freeze({
            bgColor: p.bgColor,
            text: p.text,
            muted: p.muted,
            list: p.prose,
            eyebrow: p.accent,
            headingFont: p.headingFont,
            headingTrack: p.headingTrack,
            primaryText: p.accent,
            secBorder: p.border,
            secText: p.text,
            link: p.accent,
            focus: p.accent,
            ok: p.accent,
            err: p.danger,
            rule: p.border,
            selectBg: p.surface,
            selectBorder: p.border,
            colorScheme: p.colorScheme,
            ...GATE_THEME_EXTRAS[id],
        })];
    }),
));

export const GATE_THEME_META = THEME_META_COLORS;
const GATE_THEME_META_JSON = JSON.stringify(GATE_THEME_META);

/**
 * Canonical early-boot theme script shared by `/__gate/theme-boot.js` and offline `sw.js`.
 * Contains no backslashes, backticks, or template interpolations so its SHA-256 CSP hash in `sw.js`
 * matches byte-for-byte between source and runtime template-literal evaluation.
 */
export const GATE_THEME_BOOT_JS = `try{const m=${GATE_THEME_META_JSON};let t=localStorage.getItem('${THEME_STORAGE_KEY}')||'default';if(t==='auto')t=window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches?'light':'default';if(!m[t])t='default';document.documentElement.dataset.theme=t;document.documentElement.style.backgroundColor=m[t];const mt=document.querySelector('meta[name="theme-color"]');if(mt)mt.setAttribute('content',m[t]);}catch{}\n`;

/** Core `.dgate*` layout, brand, typography, button, and status rules shared by `ui/gate.css` and `sw.js`. */
const GATE_CORE_CSS = [
    '.dgate{position:fixed;top:0;left:0;right:0;width:100%;height:100%;height:100dvh;min-height:100%;z-index:2147483647;display:flex;background-color:var(--dg-bg-color);background-image:var(--dg-bg);color:var(--dg-text);font:16px/1.45 -apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;text-shadow:none;padding:max(20px,env(safe-area-inset-top)) max(18px,env(safe-area-inset-right)) max(20px,env(safe-area-inset-bottom)) max(18px,env(safe-area-inset-left));box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain}',
    '@media (display-mode: standalone), (display-mode: fullscreen){.dgate{height:var(--app-full-h,100vh);min-height:100vh}}',
    '.dgate *{box-sizing:border-box}',
    '.dgate_card{margin:auto;width:100%;max-width:400px;display:flex;flex-direction:column;gap:12px;text-align:center;overflow-wrap:anywhere}',
    '.dgate_brand{display:flex;flex-direction:column;align-items:center;gap:10px;margin:0 auto 2px}',
    '.dgate_logo{width:84px;height:84px;border-radius:20px;overflow:hidden;border:1px solid var(--dg-logo-border);box-shadow:var(--dg-logo-shadow)}',
    '.dgate_logo svg{width:100%;height:100%;display:block}',
    '.dgate_eyebrow{font-size:11px;font-weight:600;letter-spacing:.2em;text-transform:uppercase;color:var(--dg-eyebrow);opacity:.92}',
    '.dgate h1{font-family:var(--dg-heading-font);font-size:23px;line-height:1.3;margin:0;font-weight:600;letter-spacing:var(--dg-heading-track);color:var(--dg-text)}',
    '.dgate h1:focus{outline:none}',
    '.dgate p{margin:0 0 6px;color:var(--dg-muted);font-size:15px}',
    '.dgate_btn{appearance:none;border:1px solid transparent;border-radius:10px;min-height:46px;padding:11px 16px;font:550 15px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;cursor:pointer;width:100%;touch-action:manipulation;-webkit-tap-highlight-color:transparent;transition:background 140ms ease,border-color 140ms ease}',
    '.dgate_primary{background:var(--dg-primary-bg);border-color:var(--dg-primary-border);color:var(--dg-primary-text)}',
    '.dgate_primary:active{background:var(--dg-primary-active)}',
    '.dgate :is(button,select,input):focus-visible{outline:2px solid var(--dg-focus);outline-offset:2px}',
    '.dgate_btn[disabled]{opacity:.55;cursor:default}',
    '.dgate_msg{color:var(--dg-err);font-size:14px}',
    '.dgate_msg:empty{margin-bottom:-12px}',
    '.dgate_msg.ok{color:var(--dg-ok)}',
].join('\n');

function renderGateThemeVars(t, { includeSelect = true } = {}) {
    const vars = [
        `  --dg-bg-color:${t.bgColor};`,
        `  --dg-bg:${t.bg};`,
        `  --dg-text:${t.text};`,
        `  --dg-muted:${t.muted};`,
        `  --dg-list:${t.list};`,
        `  --dg-eyebrow:${t.eyebrow};`,
        `  --dg-heading-font:${t.headingFont};`,
        `  --dg-heading-track:${t.headingTrack};`,
        `  --dg-logo-border:${t.logoBorder};`,
        `  --dg-logo-shadow:${t.logoShadow};`,
        `  --dg-primary-bg:${t.primaryBg};`,
        `  --dg-primary-border:${t.primaryBorder};`,
        `  --dg-primary-text:${t.primaryText};`,
        `  --dg-primary-active:${t.primaryActive};`,
        `  --dg-focus:${t.focus};`,
        `  --dg-ok:${t.ok};`,
        `  --dg-err:${t.err};`,
        `  --dg-rule:${t.rule};`,
    ];
    if (includeSelect) {
        vars.push(
            `  --dg-sec-bg:${t.secBg};`,
            `  --dg-sec-border:${t.secBorder};`,
            `  --dg-sec-text:${t.secText};`,
            `  --dg-sec-active:${t.secActive};`,
            `  --dg-link:${t.link};`,
            `  --dg-select-bg:${t.selectBg};`,
            `  --dg-select-border:${t.selectBorder};`,
            `  --dg-chevron:${chevron(t.chevronStroke)};`,
        );
    }
    vars.push(`  color-scheme:${t.colorScheme};`);
    return vars.join('\n');
}

const GATE_CLIENT_THEME_CSS = Object.entries(GATE_THEMES)
    .map(([id, t]) => `${id === 'default' ? '.dgate' : `.dgate[data-theme="${id}"]`}{\n${renderGateThemeVars(t, { includeSelect: true })}\n}`)
    .join('\n');

const GATE_SW_THEME_CSS = Object.entries(GATE_THEMES)
    .map(([id, t]) => `${id === 'default' ? ':root' : `:root[data-theme="${id}"]`}{\n${renderGateThemeVars(t, { includeSelect: false })}\n}`)
    .join('\n');

export function injectGateThemes(source) {
    let out = source
        .replace(/\/\*\{\{GATE_THEME_META\}\}\*\/\s*\{\}/g, () => GATE_THEME_META_JSON)
        .replace(/\/\*\{\{GATE_THEME_BOOT_JS\}\}\*\//g, () => GATE_THEME_BOOT_JS.trimEnd())
        .replace(/\/\*\{\{GATE_CORE_CSS\}\}\*\//g, () => GATE_CORE_CSS)
        .replace(/\/\*\{\{GATE_CLIENT_THEME_CSS\}\}\*\//g, () => GATE_CLIENT_THEME_CSS)
        .replace(/\/\*\{\{GATE_SW_THEME_CSS\}\}\*\//g, () => GATE_SW_THEME_CSS)
        .replace(/<!--\{\{GATE_LOGO_SVG\}\}-->/g, () => GATE_LOGO_SVG)
        .replace(/(['"])(?:\.\.\/)+shared\/lib\/account-session\.js\1/g, "'/__gate/session.js'")
        .replace(/(['"])(?:\.\.\/)+shared\/lib\/theme-tokens\.js\1/g, "'/__gate/theme-tokens.js'")
        .replace(/(['"])(?:\.\.\/)+shared\/lib\/text\.js\1/g, "'/__gate/text.js'")
        .replace(/(['"])\.\.\/prompt-presets\.mjs\1/g, "'/__gate/prompt-presets.mjs'");
    if (out.includes('/*{{GATE_SW_SCRIPT_HASH}}*/')) {
        const m = /<script>([\s\S]*?)<\/script>/.exec(out);
        const hash = m ? `sha256-${sha256(m[1]).toString('base64')}` : '';
        out = out.replace(/\/\*\{\{GATE_SW_SCRIPT_HASH\}\}\*\/\s*''/g, () => JSON.stringify(hash));
    }
    return out;
}
