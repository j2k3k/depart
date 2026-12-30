/**
 * Depart Gate UI DOM, theme sync, iOS standalone height, and shared password field helpers.
 */
import {
    THEME_STORAGE_KEY,
    THEME_META_COLORS,
    resolveThemePref,
    readIosStandaloneScreenHeight,
} from '../../../shared/lib/theme-tokens.js';

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => HTML_ESC[c]);
}

export const LOGO_SVG = '<div class="dgate_brand" aria-hidden="true"><div class="dgate_logo"><!--{{GATE_LOGO_SVG}}--></div><span class="dgate_eyebrow">Depart</span></div>';

export const esc = escapeHtml;

export const when = (t) => {
    if (!t) return 'never';
    const d = new Date(t);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
        + ', '
        + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};

export const minutesText = (m) => (m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`);

export function activeGateTheme() {
    const live = document.documentElement?.dataset?.theme;
    if (live && Object.hasOwn(THEME_META_COLORS, live)) return live;
    try {
        const pref = localStorage.getItem(THEME_STORAGE_KEY) || 'default';
        const prefersLight = Boolean(window.matchMedia?.('(prefers-color-scheme: light)')?.matches);
        return resolveThemePref(pref, prefersLight);
    } catch {
        return 'default';
    }
}

export function applyStandaloneTheme(theme) {
    const t = Object.hasOwn(THEME_META_COLORS, theme) ? theme : 'default';
    const bg = THEME_META_COLORS[t];
    document.documentElement.dataset.theme = t;
    document.documentElement.style.backgroundColor = bg;
    if (document.body) document.body.style.backgroundColor = bg;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
}

function ensureStyle() {
    if (document.getElementById('dgate_css')) return;
    const link = document.createElement('link');
    link.id = 'dgate_css';
    link.rel = 'stylesheet';
    link.href = '/__gate/gate.css';
    document.head?.appendChild?.(link);
}

function syncStandaloneGateHeight(root) {
    if (!root) return;
    try {
        const padTop = parseFloat(getComputedStyle(root).paddingTop || '0') || 0;
        if (padTop <= 22) return;
        const orientedH = readIosStandaloneScreenHeight(window, padTop);
        const ih = Number(window.innerHeight) || 0;
        if (orientedH > ih && (orientedH - ih) <= 100) {
            document.documentElement.style.setProperty('--app-full-h', `${orientedH}px`);
        }
    } catch { /* ignore */ }
}

export function passwordFieldHtml({
    id,
    name,
    label,
    autocomplete = 'current-password',
    toggleLabel = 'Show password',
    hint = '',
    minLength = 0,
    maxLength = 0,
    passwordRules = '',
    required = true,
}) {
    const attrs = [
        `id="${esc(id)}"`,
        `name="${esc(name)}"`,
        'class="dgate_text_input"',
        'type="password"',
        `autocomplete="${esc(autocomplete)}"`,
        ...(passwordRules ? [`passwordrules="${esc(passwordRules)}"`] : []),
        ...(minLength > 0 ? [`minlength="${minLength}"`] : []),
        ...(maxLength > 0 ? [`maxlength="${maxLength}"`] : []),
        ...(required ? ['required'] : []),
    ].join(' ');
    return `
        <div class="dgate_field">
            <label for="${esc(id)}">${esc(label)}</label>
            <div class="dgate_pw_wrap">
                <input ${attrs}>
                <button type="button" class="dgate_btn dgate_secondary dgate_pw_toggle" data-toggle-pw="${esc(id)}" aria-pressed="false" aria-label="${esc(toggleLabel)}">Show</button>
            </div>
            ${hint ? `<p class="dgate_hint">${esc(hint)}</p>` : ''}
        </div>`;
}

export function newPasswordFieldsHtml({
    newId,
    confirmId,
    minLen,
    hint = '',
    newToggleLabel = 'Show new password',
    confirmLabel = 'Confirm password',
}) {
    const pwRules = `minlength: ${minLen}; maxlength: 256;`;
    return passwordFieldHtml({
        id: newId,
        name: 'newPassword',
        label: 'New password',
        autocomplete: 'new-password',
        toggleLabel: newToggleLabel,
        hint,
        minLength: minLen,
        maxLength: 256,
        passwordRules: pwRules,
    }) + passwordFieldHtml({
        id: confirmId,
        name: 'confirmPassword',
        label: confirmLabel,
        autocomplete: 'new-password',
        toggleLabel: 'Show confirm password',
        minLength: minLen,
        maxLength: 256,
    });
}

export function validateNewPasswordPair(pw, confirmPw, minLen, { mismatchMessage = 'Passwords do not match.' } = {}) {
    const next = String(pw || '');
    const confirm = String(confirmPw || '');
    if (next.length < minLen) {
        return { ok: false, field: 'new', error: `Password must be at least ${minLen} characters.` };
    }
    if (next !== confirm) {
        return { ok: false, field: 'confirm', error: mismatchMessage };
    }
    return { ok: true, field: '', error: '' };
}

export function createFieldMessenger(msgEl, getFields = () => []) {
    const readFields = () => (typeof getFields === 'function' ? getFields() : getFields) || [];
    const syncInvalid = (badFields = []) => {
        const badSet = new Set(badFields.filter(Boolean));
        const msgId = msgEl?.id || '';
        for (const el of readFields()) {
            if (!el) continue;
            if (badSet.has(el)) {
                el.setAttribute('aria-invalid', 'true');
                if (msgId) el.setAttribute('aria-describedby', msgId);
            } else {
                el.removeAttribute('aria-invalid');
                el.removeAttribute('aria-describedby');
            }
        }
    };
    const error = (text, badFields = []) => {
        if (msgEl) {
            msgEl.className = 'dgate_msg';
            msgEl.textContent = text;
        }
        syncInvalid(text ? badFields : []);
    };
    const ok = (text) => {
        if (msgEl) {
            msgEl.className = 'dgate_msg ok';
            msgEl.textContent = text;
        }
        syncInvalid([]);
    };
    const clear = () => {
        if (msgEl) {
            msgEl.className = 'dgate_msg';
            msgEl.textContent = '';
        }
        syncInvalid([]);
    };
    return { error, ok, clear };
}

export function wirePasswordToggles(root) {
    root.querySelectorAll?.('[data-toggle-pw]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const targetId = btn.getAttribute('data-toggle-pw');
            const input = targetId ? root.querySelector(`#${targetId}`) : null;
            if (!input) return;
            const reveal = input.type === 'password';
            input.type = reveal ? 'text' : 'password';
            btn.setAttribute('aria-pressed', String(reveal));
            btn.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
            btn.textContent = reveal ? 'Hide' : 'Show';
        });
    });
}

let mountSeq = 0;

export function mount(html, { focusSelector = '' } = {}) {
    ensureStyle();
    const root = document.createElement('div');
    root.className = 'dgate';
    root.dataset.theme = activeGateTheme();
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.innerHTML = `<div class="dgate_card">${html}</div>`;
    const h1 = root.querySelector('h1');
    if (h1) {
        const titleId = h1.id || `dgate_title_${++mountSeq}`;
        h1.id = titleId;
        h1.tabIndex = -1;
        root.setAttribute('aria-labelledby', titleId);
    }
    document.body.appendChild(root);
    syncStandaloneGateHeight(root);
    wirePasswordToggles(root);
    const focusEl = (focusSelector ? root.querySelector(focusSelector) : null) || h1;
    try { focusEl?.focus?.(); } catch { /* ignore */ }
    return root;
}
