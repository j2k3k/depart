/**
 * Zero-build auto-escaping HTML tagged template & trusted-raw wrapper.
 *
 * Interpolated values are escaped automatically via `escapeHtml`. Nested `html`
 * fragments, arrays of fragments/values, and explicit `raw()` wrappers pass
 * through unescaped; `null`, `undefined`, and `false` render as empty strings.
 */
import { escapeHtml } from '../../shared/lib/text.js';

const SAFE_TAG = Symbol('depart.safeHtml');

class SafeHtml {
    constructor(value) {
        this[SAFE_TAG] = true;
        this.value = String(value ?? '');
    }
    toString() { return this.value; }
    valueOf() { return this.value; }
    [Symbol.toPrimitive]() { return this.value; }
}

export function raw(value) {
    return (value && value[SAFE_TAG]) ? value : new SafeHtml(value);
}

function renderPart(val) {
    if (val === null || val === undefined || val === false) return '';
    if (val[SAFE_TAG]) return val.value;
    if (Array.isArray(val)) return val.map(renderPart).join('');
    return escapeHtml(val);
}

export function html(strings, ...values) {
    let out = strings[0];
    for (let i = 0; i < values.length; i++) {
        out += renderPart(values[i]) + strings[i + 1];
    }
    return new SafeHtml(out);
}

export function setHtml(el, frag) {
    if (el) el.innerHTML = String(frag ?? '');
    return el;
}

/**
 * Copies `text` via the Clipboard API with an offscreen `<textarea>` `execCommand('copy')`
 * fallback and optional pre/post-await `isLocked()` abort. Returns `true` when copied.
 */
export async function copyText(text, { isLocked = null, trim = false } = {}) {
    const value = trim ? String(text ?? '').trim() : String(text ?? '');
    if (!value || isLocked?.()) return false;
    try {
        if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') {
            throw new Error('Clipboard API unavailable');
        }
        await globalThis.navigator.clipboard.writeText(value);
        return !isLocked?.();
    } catch {
        if (isLocked?.()) return false;
        const doc = globalThis.document;
        if (!doc?.createElement || !doc?.body) return false;
        let ta = null;
        try {
            ta = doc.createElement('textarea');
            ta.value = value;
            ta.setAttribute?.('readonly', '');
            if (ta.style) {
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
            }
            doc.body.appendChild(ta);
            ta.select?.();
            return Boolean(doc.execCommand?.('copy'));
        } catch {
            return false;
        } finally {
            ta?.remove?.();
        }
    }
}

/**
 * Triggers a browser file download for `blob` as `filename`.
 * Appends `<a download>` to `document.body` before clicking (required by Safari/Firefox),
 * removes it cleanly in `finally`, and schedules `URL.revokeObjectURL`.
 */
export function downloadBlob(blob, filename) {
    const doc = globalThis.document;
    const UrlApi = globalThis.URL;
    if (!doc?.createElement || !doc?.body || typeof UrlApi?.createObjectURL !== 'function') return false;
    const url = UrlApi.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = url;
    a.download = String(filename || 'download');
    try {
        doc.body.appendChild(a);
        a.click();
    } finally {
        if (typeof a.remove === 'function') a.remove();
        else doc.body.removeChild?.(a);
        const timer = setTimeout(() => { try { UrlApi.revokeObjectURL?.(url); } catch { /* ignore */ } }, 1000);
        timer?.unref?.();
    }
    return true;
}
