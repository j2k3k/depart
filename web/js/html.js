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
