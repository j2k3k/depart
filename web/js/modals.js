/**
 * Lightweight Toast notifications & Accessible Focus-Trapped Modal Dialog controller.
 *
 * Layering invariant:
 *  - Manages `inert` ONLY on background siblings inside `#app` (never touching `#app.inert`
 *    or `#gateCover` / `.dgate` which live outside `#app` and are owned by Gate).
 *  - Traps `Tab` / `Shift+Tab` inside the active modal dialog and restores prior focus on close.
 */
import { isAppLocked } from './gate-ui.js';

const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root) {
    if (!root?.querySelectorAll) return [];
    const out = [];
    for (const el of root.querySelectorAll(FOCUSABLE_SEL)) {
        if (el.hidden || el.closest?.('[hidden]') || el.hasAttribute?.('inert')) continue;
        if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue;
        out.push(el);
    }
    return out;
}

const MAX_TOASTS = 3;

export function createSiblingInert(overlayEl, exemptEl = null) {
    let inertSiblings = [];
    return (on) => {
        if (!on) {
            for (const el of inertSiblings) {
                try { el.inert = false; } catch { /* ignore */ }
            }
            inertSiblings = [];
            return;
        }
        if (overlayEl) {
            try { overlayEl.inert = false; } catch { /* ignore */ }
        }
        const parent = overlayEl?.parentElement;
        if (!parent?.children || inertSiblings.length) return;
        const active = globalThis.document?.activeElement;
        for (const child of parent.children) {
            if (child === overlayEl || child === exemptEl || child.id === 'toastStack' || child.inert) continue;
            if (active && child.contains?.(active)) {
                try { active.blur?.(); } catch { /* ignore */ }
            }
            try {
                child.inert = true;
                inertSiblings.push(child);
            } catch { /* ignore */ }
        }
    };
}

export function trapOverlayTab(e, overlayEl, trapRoot = overlayEl) {
    if (e.key !== 'Tab' || !overlayEl || overlayEl.hidden || overlayEl.inert || isAppLocked()) return;
    const root = trapRoot || overlayEl;
    const focusable = getFocusableElements(root);
    if (!focusable.length) {
        e.preventDefault();
        root.focus?.({ preventScroll: true });
        return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = globalThis.document?.activeElement;
    if (e.shiftKey) {
        if (!active || active === first || active === root || !root.contains?.(active)) {
            e.preventDefault();
            last.focus?.({ preventScroll: true });
        }
    } else if (!active || active === last || !root.contains?.(active)) {
        e.preventDefault();
        first.focus?.({ preventScroll: true });
    }
}

export function createUiDialogs({ toastStackEl, modalBackdropEl, modalTitleEl, modalBodyEl, modalFooterEl, closeBtn, dialogEl }) {
    const activeToasts = [];

    function syncToastLayout() {
        const hasAny = activeToasts.length > 0;
        globalThis.document?.body?.classList?.toggle?.('dep-has-toast', hasAny);
        if (!hasAny) {
            globalThis.document?.documentElement?.style?.removeProperty?.('--dep-toast-h');
            return;
        }
        const h = typeof toastStackEl?.getBoundingClientRect === 'function'
            ? Math.ceil(toastStackEl.getBoundingClientRect().height || 0)
            : 0;
        if (h > 0) globalThis.document?.documentElement?.style?.setProperty?.('--dep-toast-h', `${h}px`);
    }

    function removeToastEntry(entry) {
        if (!entry) return;
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }
        const idx = activeToasts.indexOf(entry);
        if (idx >= 0) activeToasts.splice(idx, 1);
        entry.el?.remove?.();
        syncToastLayout();
    }

    function toast(message, kind = 'info', ms = 3200) {
        const text = String(message || '').trim();
        if (!text) return;
        // Coalesce identical visible toast messages instead of stacking duplicates.
        const existing = activeToasts.find(t => t.text === text && t.kind === kind && t.el?.isConnected !== false);
        if (existing) {
            if (existing.timer) clearTimeout(existing.timer);
            const idx = activeToasts.indexOf(existing);
            if (idx >= 0 && idx < activeToasts.length - 1) {
                activeToasts.splice(idx, 1);
                activeToasts.push(existing);
                toastStackEl.appendChild(existing.el);
            }
            existing.timer = setTimeout(() => removeToastEntry(existing), ms);
            syncToastLayout();
            return;
        }
        while (activeToasts.length >= MAX_TOASTS) {
            removeToastEntry(activeToasts[0]);
        }
        const el = document.createElement('div');
        el.className = `dep-toast${kind === 'error' ? ' is-error' : (kind === 'ok' ? ' is-ok' : '')}`;
        el.textContent = text;
        toastStackEl.appendChild(el);
        const entry = { el, text, kind, timer: null };
        activeToasts.push(entry);
        entry.timer = setTimeout(() => removeToastEntry(entry), ms);
        syncToastLayout();
    }

    let modalOnClose = null;
    let modalCanClose = null;
    let modalReturnFocus = null;
    let syncingClose = false;
    const setBackgroundInert = createSiblingInert(modalBackdropEl, toastStackEl);
    const onTrapKeydown = (e) => trapOverlayTab(e, modalBackdropEl, dialogEl || modalBackdropEl);

    function syncCloseBtn() {
        if (!closeBtn || syncingClose) return;
        syncingClose = true;
        try {
            closeBtn.disabled = Boolean(modalCanClose && !modalCanClose({ dryRun: true }));
        } finally {
            syncingClose = false;
        }
    }

    function closeModal({ force = false } = {}) {
        if (!force && modalCanClose && !modalCanClose({ dryRun: false })) return false;
        const fn = modalOnClose;
        const prevFocus = modalReturnFocus;
        modalOnClose = null;
        modalCanClose = null;
        modalReturnFocus = null;
        if (closeBtn) closeBtn.disabled = false;
        modalBackdropEl.hidden = true;
        dialogEl?.classList?.remove?.('is-wide');
        modalFooterEl?.classList?.remove?.('dep-cand-actions');
        globalThis.document?.body?.classList?.remove('dep-modal-open');
        setBackgroundInert(false);
        modalBodyEl.innerHTML = '';
        modalFooterEl.innerHTML = '';
        if (fn) {
            try { fn(); } catch { /* ignore */ }
        }
        if (prevFocus && globalThis.document?.contains?.(prevFocus)) {
            try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
        return true;
    }

    function openModal({ title, bodyHtml, buttons = [], onMount = null, onClose = null, canClose = null, wide = false }) {
        if (!modalBackdropEl.hidden && modalCanClose && !modalCanClose({ dryRun: false })) return false;
        if (modalOnClose) {
            const prevClose = modalOnClose;
            modalOnClose = null;
            modalCanClose = null;
            try { prevClose(); } catch { /* ignore */ }
        } else {
            const cur = globalThis.document?.activeElement;
            modalReturnFocus = (typeof HTMLElement !== 'undefined' && cur instanceof HTMLElement) ? cur : (cur || null);
        }
        dialogEl?.classList?.toggle?.('is-wide', Boolean(wide));
        modalTitleEl.textContent = title;
        modalBodyEl.innerHTML = String(bodyHtml ?? '');
        modalFooterEl?.classList?.remove?.('dep-cand-actions');
        modalOnClose = typeof onClose === 'function' ? onClose : null;
        modalCanClose = typeof canClose === 'function' ? canClose : null;

        function setButtons(nextButtons = [], opts = {}) {
            modalFooterEl.innerHTML = '';
            if (typeof opts?.candActions === 'boolean') {
                modalFooterEl.classList?.toggle?.('dep-cand-actions', opts.candActions);
            }
            if (opts?.question) {
                const q = document.createElement('span');
                q.className = 'dep-muted dep-text-xs dep-modal-confirm-q';
                q.textContent = String(opts.question);
                modalFooterEl.appendChild(q);
            }
            for (const b of nextButtons) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `dep-btn dep-btn-sm ${b.primary ? 'dep-btn-primary' : ''} ${b.danger ? 'dep-btn-danger' : ''}`;
                btn.textContent = b.label;
                if (b.disabled) btn.disabled = true;
                btn.addEventListener('click', () => {
                    if (!btn.disabled) b.onClick?.(closeModal);
                });
                modalFooterEl.appendChild(btn);
            }
            syncCloseBtn();
        }
        setButtons(buttons);

        modalBackdropEl.hidden = false;
        globalThis.document?.body?.classList?.add('dep-modal-open');
        setBackgroundInert(true);
        onMount?.(modalBodyEl, {
            footerEl: modalFooterEl,
            setTitle: (nextTitle) => { modalTitleEl.textContent = String(nextTitle ?? ''); },
            setButtons,
            close: (opts) => closeModal(opts),
        });
        syncCloseBtn();
        const active = globalThis.document?.activeElement;
        if (!modalBackdropEl.contains?.(active)) {
            const trapRoot = dialogEl || modalBackdropEl;
            const firstField = modalBodyEl.querySelector?.('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])');
            (firstField || trapRoot || closeBtn)?.focus?.({ preventScroll: true });
        }
        return true;
    }

    /** Non-blocking DOM-safe confirmation dialog (never interpolates strings into innerHTML). */
    function confirmDialog({ title = 'Confirm', message = '', confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false } = {}) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (val) => {
                if (settled) return;
                settled = true;
                resolve(Boolean(val));
            };
            const opened = openModal({
                title: String(title || 'Confirm'),
                bodyHtml: '',
                buttons: [
                    { label: String(cancelLabel || 'Cancel'), onClick: (close) => { finish(false); close({ force: true }); } },
                    { label: String(confirmLabel || 'Confirm'), primary: !danger, danger: Boolean(danger), onClick: (close) => { finish(true); close({ force: true }); } },
                ],
                onMount: (body) => {
                    const p = document.createElement('p');
                    p.className = 'dep-muted';
                    p.style.margin = '0';
                    p.textContent = String(message || '');
                    body.appendChild(p);
                },
                onClose: () => finish(false),
            });
            if (!opened) finish(false);
        });
    }

    closeBtn?.addEventListener?.('click', () => closeModal());
    modalBackdropEl?.addEventListener?.('click', (e) => { if (e.target === modalBackdropEl) closeModal(); });
    modalBackdropEl?.addEventListener?.('keydown', onTrapKeydown);

    return { toast, openModal, closeModal, confirmDialog };
}
