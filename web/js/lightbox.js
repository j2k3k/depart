/**
 * 5x Zoom Lightbox Controller (pinch, wheel, drag, double-tap, prev/next, keyboard).
 */
import { isAppLocked } from './gate-ui.js';
import { createSiblingInert, trapOverlayTab } from './modals.js';

export function createLightboxController({ lightboxEl, normalizeImageUrl }) {
    const lb = {
        open: false,
        items: [],
        index: 0,
        scale: 1,
        tx: 0,
        ty: 0,
        dragging: false,
        startX: 0,
        startY: 0,
        pinchDist: 0,
        pinchScale: 1,
        lastTap: 0,
        lastTouchDoubleTap: 0,
    };

    function clampTransform() {
        lb.scale = Math.max(1, Math.min(5, lb.scale));
        if (lb.scale <= 1.01) {
            lb.scale = 1;
            lb.tx = 0;
            lb.ty = 0;
            return;
        }
        const maxPan = 220 * (lb.scale - 1);
        lb.tx = Math.max(-maxPan, Math.min(maxPan, lb.tx));
        lb.ty = Math.max(-maxPan, Math.min(maxPan, lb.ty));
    }

    function applyTransform() {
        const img = lightboxEl?.querySelector('#lbImage');
        const zoomLabel = lightboxEl?.querySelector('#lbZoomLabel');
        clampTransform();
        if (img) img.style.transform = `translate3d(${lb.tx}px, ${lb.ty}px, 0) scale(${lb.scale})`;
        if (zoomLabel) zoomLabel.textContent = `${Math.round(lb.scale * 100)}%`;
    }

    function renderFrame() {
        if (!lightboxEl || !lb.open) return;
        const item = lb.items[lb.index];
        if (!item) { close(); return; }
        const img = lightboxEl.querySelector('#lbImage');
        const counter = lightboxEl.querySelector('#lbCounter');
        const prevBtn = lightboxEl.querySelector('#lbPrev');
        const nextBtn = lightboxEl.querySelector('#lbNext');
        if (img) {
            img.src = normalizeImageUrl(item.url);
            img.alt = item.title || 'Story picture';
        }
        lb.scale = 1; lb.tx = 0; lb.ty = 0;
        applyTransform();
        if (counter) counter.textContent = lb.items.length > 1 ? `${lb.index + 1} / ${lb.items.length}` : '';
        if (prevBtn) prevBtn.hidden = lb.items.length <= 1;
        if (nextBtn) nextBtn.hidden = lb.items.length <= 1;
    }

    let returnFocus = null;
    const setBackgroundInert = createSiblingInert(lightboxEl);
    function open(items, startIndex = 0) {
        if (!lightboxEl || !Array.isArray(items) || !items.length || isAppLocked()) return;
        const doc = globalThis.document;
        const active = doc?.activeElement || null;
        returnFocus = (typeof HTMLElement !== 'undefined' && active instanceof HTMLElement) ? active : null;
        if (returnFocus && !lightboxEl.contains?.(returnFocus)) {
            try { returnFocus.blur?.(); } catch { /* ignore */ }
        }
        lb.open = true;
        lb.items = items;
        lb.index = Math.max(0, Math.min(items.length - 1, startIndex));
        lightboxEl.hidden = false;
        setBackgroundInert(true);
        renderFrame();
        lightboxEl.querySelector?.('#lbClose')?.focus?.({ preventScroll: true });
    }

    function close() {
        const prevFocus = returnFocus;
        returnFocus = null;
        lb.open = false;
        lb.items = [];
        lb.scale = 1; lb.tx = 0; lb.ty = 0;
        if (lightboxEl) {
            const img = lightboxEl.querySelector?.('#lbImage');
            if (img) img.removeAttribute?.('src');
            lightboxEl.hidden = true;
        }
        setBackgroundInert(false);
        const doc = globalThis.document;
        if (prevFocus && doc?.contains?.(prevFocus)) {
            try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
    }

    if (lightboxEl) {
        const stage = lightboxEl.querySelector('#lbStage');
        lightboxEl.querySelector('#lbClose')?.addEventListener('click', close);
        lightboxEl.querySelector('#lbZoomIn')?.addEventListener('click', () => { lb.scale = Math.min(5, lb.scale + 0.5); applyTransform(); });
        lightboxEl.querySelector('#lbZoomOut')?.addEventListener('click', () => { lb.scale = Math.max(1, lb.scale - 0.5); applyTransform(); });
        lightboxEl.querySelector('#lbZoomReset')?.addEventListener('click', () => { lb.scale = 1; lb.tx = 0; lb.ty = 0; applyTransform(); });
        lightboxEl.querySelector('#lbPrev')?.addEventListener('click', () => {
            if (lb.items.length > 1) { lb.index = (lb.index - 1 + lb.items.length) % lb.items.length; renderFrame(); }
        });
        lightboxEl.querySelector('#lbNext')?.addEventListener('click', () => {
            if (lb.items.length > 1) { lb.index = (lb.index + 1) % lb.items.length; renderFrame(); }
        });

        stage?.addEventListener('wheel', (e) => {
            e.preventDefault();
            lb.scale = Math.max(1, Math.min(5, lb.scale * (e.deltaY < 0 ? 1.15 : 0.87)));
            applyTransform();
        }, { passive: false });

        stage?.addEventListener('dblclick', (e) => {
            if (e.target.closest?.('button')) return;
            if (Date.now() - lb.lastTouchDoubleTap < 450) return;
            lb.scale = lb.scale > 1.2 ? 1 : 2.5;
            if (lb.scale === 1) { lb.tx = 0; lb.ty = 0; }
            applyTransform();
        });

        stage?.addEventListener('pointerdown', (e) => {
            if (e.target.closest?.('button')) return;
            if (e.pointerType === 'touch') return;
            if (lb.scale <= 1) return;
            lb.dragging = true;
            lb.startX = e.clientX - lb.tx;
            lb.startY = e.clientY - lb.ty;
            stage.setPointerCapture?.(e.pointerId);
        });
        stage?.addEventListener('pointermove', (e) => {
            if (!lb.dragging) return;
            lb.tx = e.clientX - lb.startX;
            lb.ty = e.clientY - lb.startY;
            applyTransform();
        });
        stage?.addEventListener('pointerup', () => { lb.dragging = false; });
        stage?.addEventListener('pointercancel', () => { lb.dragging = false; });

        stage?.addEventListener('touchstart', (e) => {
            if (e.target.closest?.('button')) return;
            if (e.touches.length === 2) {
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                lb.pinchDist = Math.hypot(dx, dy);
                lb.pinchScale = lb.scale;
            } else if (e.touches.length === 1) {
                const now = Date.now();
                if (now - lb.lastTap < 280) {
                    lb.lastTouchDoubleTap = now;
                    lb.scale = lb.scale > 1.2 ? 1 : 2.5;
                    if (lb.scale === 1) { lb.tx = 0; lb.ty = 0; }
                    applyTransform();
                }
                lb.lastTap = now;
                if (lb.scale > 1) {
                    lb.dragging = true;
                    lb.startX = e.touches[0].clientX - lb.tx;
                    lb.startY = e.touches[0].clientY - lb.ty;
                }
            }
        }, { passive: true });
        stage?.addEventListener('touchmove', (e) => {
            if (e.touches.length === 2 && lb.pinchDist > 0) {
                e.preventDefault();
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                lb.scale = lb.pinchScale * (Math.hypot(dx, dy) / lb.pinchDist);
                applyTransform();
            } else if (e.touches.length === 1 && lb.dragging) {
                e.preventDefault();
                lb.tx = e.touches[0].clientX - lb.startX;
                lb.ty = e.touches[0].clientY - lb.startY;
                applyTransform();
            }
        }, { passive: false });
        stage?.addEventListener('touchend', () => {
            lb.dragging = false;
            lb.pinchDist = 0;
        }, { passive: true });
        stage?.addEventListener('touchcancel', () => {
            lb.dragging = false;
            lb.pinchDist = 0;
        }, { passive: true });

        globalThis.window?.addEventListener?.('keydown', (e) => {
            if (!lb.open || lightboxEl.hidden || lightboxEl.inert || isAppLocked() || e.isComposing) return;
            if (e.key === 'Tab') {
                trapOverlayTab(e, lightboxEl);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                close();
            } else if (e.key === 'ArrowLeft' && lb.items.length > 1) {
                e.preventDefault();
                e.stopImmediatePropagation();
                lb.index = (lb.index - 1 + lb.items.length) % lb.items.length;
                renderFrame();
            } else if (e.key === 'ArrowRight' && lb.items.length > 1) {
                e.preventDefault();
                e.stopImmediatePropagation();
                lb.index = (lb.index + 1) % lb.items.length;
                renderFrame();
            }
        }, { capture: true });
    }

    return {
        get isOpen() { return lb.open; },
        open,
        close,
    };
}
