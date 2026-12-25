/**
 * Depart Gate: Allowlisted mtime-cached static asset server & page shell renderer.
 *
 * Serves Gate UI modules, external stylesheet, shared session/theme-tokens modules,
 * offline service worker, and `page.html` without adding any unauthenticated `PUBLIC_PATHS`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE_THEME_BOOT_JS, injectGateThemes } from './themes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..');

export const GATE_PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const JS_HEADERS = Object.freeze({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
const CSS_HEADERS = Object.freeze({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
const SW_HEADERS = Object.freeze({
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Service-Worker-Allowed': '/',
});

const GATE_BOOT_JS = "import { startPage } from '/__gate/client.js';\nconst el = document.getElementById('dgate-data');\nif (el) startPage(JSON.parse(el.textContent || '{}'));\n";

const INLINE_ASSETS = new Map([
    ['/theme-boot.js', { text: GATE_THEME_BOOT_JS, headers: JS_HEADERS }],
    ['/boot.js', { text: GATE_BOOT_JS, headers: JS_HEADERS }],
]);

const FILE_ASSETS = new Map([
    ['/client.js', { filePath: path.join(HERE, 'client.js'), headers: JS_HEADERS, transform: true }],
    ['/sw.js', { filePath: path.join(HERE, 'sw.js'), headers: SW_HEADERS, transform: true }],
    ['/session.js', { filePath: path.join(PROJECT_ROOT, 'shared', 'lib', 'account-session.js'), headers: JS_HEADERS, transform: false }],
    ['/theme-tokens.js', { filePath: path.join(PROJECT_ROOT, 'shared', 'lib', 'theme-tokens.js'), headers: JS_HEADERS, transform: false }],
    ['/text.js', { filePath: path.join(PROJECT_ROOT, 'shared', 'lib', 'text.js'), headers: JS_HEADERS, transform: true }],
    ['/prompt-presets.mjs', { filePath: path.join(PROJECT_ROOT, 'shared', 'prompt-presets.mjs'), headers: JS_HEADERS, transform: false }],
    ['/gate.css', { filePath: path.join(HERE, 'ui', 'gate.css'), headers: CSS_HEADERS, transform: true }],
    ['/ui/rpc.js', { filePath: path.join(HERE, 'ui', 'rpc.js'), headers: JS_HEADERS, transform: true }],
    ['/ui/dom.js', { filePath: path.join(HERE, 'ui', 'dom.js'), headers: JS_HEADERS, transform: true }],
    ['/ui/recovery.js', { filePath: path.join(HERE, 'ui', 'recovery.js'), headers: JS_HEADERS, transform: true }],
    ['/ui/screens/unlock.js', { filePath: path.join(HERE, 'ui', 'screens', 'unlock.js'), headers: JS_HEADERS, transform: true }],
    ['/ui/screens/pair.js', { filePath: path.join(HERE, 'ui', 'screens', 'pair.js'), headers: JS_HEADERS, transform: true }],
    ['/ui/screens/setup.js', { filePath: path.join(HERE, 'ui', 'screens', 'setup.js'), headers: JS_HEADERS, transform: true }],
    ['/ui/screens/settings.js', { filePath: path.join(HERE, 'ui', 'screens', 'settings.js'), headers: JS_HEADERS, transform: true }],
]);

const fileCache = new Map();

function readCachedAsset(spec) {
    const cached = fileCache.get(spec.filePath);
    try {
        const { mtimeMs } = fs.statSync(spec.filePath);
        if (cached && cached.mtimeMs === mtimeMs) return cached.text;
        const raw = fs.readFileSync(spec.filePath, 'utf8');
        const text = spec.transform ? injectGateThemes(raw) : raw;
        fileCache.set(spec.filePath, { mtimeMs, text });
        return text;
    } catch {
        return cached ? cached.text : null;
    }
}

/** Returns `{ text, headers }` for an allowlisted `/__gate/*` static asset route, or `null`. */
export function getGateAsset(route) {
    const inline = INLINE_ASSETS.get(route);
    if (inline) return inline;
    const spec = FILE_ASSETS.get(route);
    if (!spec) return null;
    const text = readCachedAsset(spec);
    if (text === null) return null;
    return { text, headers: spec.headers };
}

const PAGE_PATH = path.join(HERE, 'page.html');
const FALLBACK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, viewport-fit=cover, initial-scale=1, interactive-widget=resizes-content">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Depart"><meta name="theme-color" content="#030914"><title>Depart</title>
<style>html,body{margin:0;background:#030914;color:#fbf7ec;color-scheme:dark}</style><script src="/__gate/theme-boot.js"></script></head><body>
<script id="dgate-data" type="application/json">{{DATA}}</script><script type="module" src="/__gate/boot.js"></script></body></html>`;
let pageCache = { mtimeMs: -1, text: FALLBACK_PAGE };

function pageTemplate() {
    try {
        const { mtimeMs } = fs.statSync(PAGE_PATH);
        if (mtimeMs !== pageCache.mtimeMs) {
            const text = injectGateThemes(fs.readFileSync(PAGE_PATH, 'utf8'));
            pageCache = { mtimeMs, text: text.includes('{{DATA}}') ? text : FALLBACK_PAGE };
        }
    } catch { /* keep the last good copy */ }
    return pageCache.text;
}

export function renderPage(data) {
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    return pageTemplate().replaceAll('{{DATA}}', () => json);
}
