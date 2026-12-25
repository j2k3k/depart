/**
 * Cross-Device Viewport & Keyboard Fit (iOS Standalone PWA, iOS Safari, iPadOS, Android, Desktop).
 *
 * Keeps a single 3-row flexbox shell sized accurately to the true visible viewport:
 *  - Compensates for the iOS standalone `black-translucent` + `viewport-fit=cover` chin gap
 *    (where WebKit reports `innerHeight` / `visualViewport.height` short by `safe-area-inset-top`)
 *    ONLY when running full-width in iOS standalone mode with a positive top safe-area inset and
 *    the software keyboard closed — never over-sizing Safari tabs, iPad Split View, Android, or desktop.
 *  - Publishes `--app-h`, `--app-full-h`, and `--app-y` on BOTH `document.documentElement` (`:root`)
 *    and `appEl` so sibling overlays (`#dep_finder`, sheets, modals, lightbox, privacy veil) track
 *    the exact visible height on every device.
 *  - Handles iOS standalone PWA WebKit quirks where `visualViewport.resize` is dropped or delayed
 *    after `focusin`, Face ID sheets, or app-switching: settles on `focusin`/`focusout`/`pageshow`/
 *    `focus`/`visibilitychange`, reconciles `visualViewport.height` with `window.innerHeight` while
 *    typing, re-reads `offsetTop` after snapping `scrollTo(0, 0)`, and issues a non-blurring 1px
 *    scroll nudge if standalone WebKit leaves viewport bounds stale while an input is focused.
 *  - Distinguishes mobile software keyboards from desktop window resizes and orientation / Split View
 *    width changes so `.kb-open` never gets stuck on desktop or after rotation.
 */

import { readIosStandaloneScreenHeight } from '../../shared/lib/theme-tokens.js';

function isEditableTarget(el) {
    if (!el || typeof el !== 'object') return false;
    const tag = String(el.tagName || '').toUpperCase();
    return tag === 'TEXTAREA' || tag === 'INPUT' || el.isContentEditable === true;
}

function readSafeTop(appEl, win) {
    try {
        const cs = win.getComputedStyle?.(appEl);
        const top = parseFloat(cs?.paddingTop || '0');
        return Number.isFinite(top) && top > 0 ? top : 0;
    } catch {
        return 0;
    }
}

export function bindViewport({ appEl, scrollEl, win = globalThis } = {}) {
    if (!appEl || !win) return { sync() {}, destroy() {}, isKeyboardOpen: () => false };

    const doc = win.document || (typeof document !== 'undefined' ? document : null);
    let lastWidth = Math.round(win.visualViewport?.width || win.innerWidth || 0);
    let baselineHeight = Math.max(win.innerHeight || 0, win.visualViewport?.height || 0);
    let keyboardOpen = false;
    let lastAppH = -1;
    let lastFullH = -1;
    let lastAppY = -1;
    let lastDockH = -1;
    let rafId = 0;
    let focusNudgeTimer = 0;
    let nudgedForFocus = false;
    const settleTimers = new Set();
    const dockEl = appEl.querySelector?.('#depDock') || null;
    let dockObserver = null;

    function applyVar(name, value) {
        appEl.style.setProperty(name, value);
        doc?.documentElement?.style?.setProperty?.(name, value);
    }

    function measureDock() {
        if (!dockEl || typeof dockEl.getBoundingClientRect !== 'function') return;
        const h = Math.ceil(dockEl.getBoundingClientRect().height || 0);
        if (h !== lastDockH) {
            lastDockH = h;
            applyVar('--dep-dock-h', `${h}px`);
        }
    }

    function clearFocusNudge() {
        if (focusNudgeTimer) {
            win.clearTimeout?.(focusNudgeTimer);
            focusNudgeTimer = 0;
        }
    }

    function measure() {
        const vv = win.visualViewport;
        const activeEditable = isEditableTarget(doc?.activeElement);
        const vvH = (vv && Number.isFinite(vv.height) && vv.height >= 120) ? vv.height : 0;
        const winH = (Number.isFinite(win.innerHeight) && win.innerHeight >= 120) ? win.innerHeight : 0;
        const isUnzoomed = !vv?.scale || Math.abs(vv.scale - 1) < 0.02;
        // While typing, honor whichever viewport API shrunk first (guards iOS standalone desync).
        // When not typing, prefer visualViewport.height so a stuck small innerHeight doesn't trap dismissal.
        const rawH = (activeEditable && vvH && winH && isUnzoomed)
            ? Math.min(vvH, winH)
            : (vvH || winH);
        if (!rawH || rawH < 120) return;

        const curW = Math.round(vv?.width || win.innerWidth || 0);
        const widthChanged = curW > 0 && lastWidth > 0 && Math.abs(curW - lastWidth) > 2;
        if (curW > 0) lastWidth = curW;

        const safeTop = readSafeTop(appEl, win);
        const iosScreenH = readIosStandaloneScreenHeight(win, safeTop);

        // Compensate ONLY small non-keyboard iOS standalone chin shortfalls (<= max(safeTop+16, 90px)).
        const vvShrunkInsideLayout = Boolean(vv && win.innerHeight && (win.innerHeight - vv.height) > 120);
        const chinThreshold = Math.max(safeTop + 16, 90);
        const chinGap = iosScreenH > rawH ? (iosScreenH - rawH) : 0;
        const effectiveH = (!vvShrunkInsideLayout && chinGap > 0 && chinGap <= chinThreshold) ? iosScreenH : rawH;
        const fullH = Math.max(effectiveH, iosScreenH || 0, win.innerHeight || 0);

        if (widthChanged) {
            baselineHeight = Math.max(effectiveH, iosScreenH || 0);
        } else if (effectiveH > baselineHeight) {
            baselineHeight = effectiveH;
        }

        const heightDrop = baselineHeight - effectiveH;
        const hasCoarsePointer = Boolean(win.matchMedia?.('(pointer: coarse)')?.matches);
        const kbNow = heightDrop > 120 && (
            vvShrunkInsideLayout
            || (activeEditable && (hasCoarsePointer || !win.matchMedia))
        );

        // Desktop window shrunk vertically (not a software keyboard): adopt new height as baseline.
        if (!kbNow && heightDrop > 0 && !vvShrunkInsideLayout && !activeEditable) {
            baselineHeight = Math.max(effectiveH, iosScreenH || 0);
        }

        // If iOS attempted to scroll the layout viewport when focusing a textarea, snap back to 0 FIRST
        // so visualViewport.offsetTop is read after the snap instead of applying a stale offset.
        if ((win.scrollY || 0) !== 0 || (win.scrollX || 0) !== 0) {
            try { win.scrollTo(0, 0); } catch { /* ignore */ }
        }
        const rawTop = vv ? vv.offsetTop : 0;

        const nextH = Math.round(effectiveH);
        const nextFullH = Math.round(Math.max(nextH, fullH));
        const nextY = Math.round(Math.max(0, rawTop));
        const changed = kbNow !== keyboardOpen;
        if (kbNow) clearFocusNudge();
        if (nextH === lastAppH && nextFullH === lastFullH && nextY === lastAppY && !changed && !widthChanged) return;

        // Preserve bottom-pinned reading position when opening the keyboard or rotating.
        const shouldPinBottom = Boolean(scrollEl && ((changed && kbNow) || widthChanged));
        const wasNearBottom = shouldPinBottom
            ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) < 48
            : false;

        if (nextH !== lastAppH) {
            applyVar('--app-h', `${nextH}px`);
            lastAppH = nextH;
        }
        if (nextFullH !== lastFullH) {
            applyVar('--app-full-h', `${nextFullH}px`);
            lastFullH = nextFullH;
        }
        if (nextY !== lastAppY) {
            applyVar('--app-y', `${nextY}px`);
            lastAppY = nextY;
        }
        if (changed) {
            appEl.classList.toggle('kb-open', kbNow);
            keyboardOpen = kbNow;
        }

        // Keep the latest prose visible when the keyboard opens or after rotation if reading at the bottom.
        if (wasNearBottom && scrollEl) {
            scrollEl.scrollTop = scrollEl.scrollHeight;
        }
    }

    function schedule() {
        if (rafId) return;
        rafId = win.requestAnimationFrame
            ? win.requestAnimationFrame(() => { rafId = 0; measure(); })
            : (measure(), 0);
    }

    function scheduleSettle(delays) {
        if (typeof win.setTimeout !== 'function') return;
        for (const ms of delays) {
            const id = win.setTimeout(() => {
                settleTimers.delete(id);
                measure();
            }, ms);
            settleTimers.add(id);
        }
    }

    function onOrientation() {
        baselineHeight = 0;
        nudgedForFocus = false;
        clearFocusNudge();
        schedule();
        scheduleSettle([150, 350]);
    }

    function onFocusIn(e) {
        const target = e?.target || doc?.activeElement;
        if (!isEditableTarget(target)) return;
        nudgedForFocus = false;
        clearFocusNudge();
        schedule();
        // iOS standalone PWAs often drop or delay visualViewport.resize during the keyboard animation.
        scheduleSettle([60, 180, 350, 600]);
        // Non-blurring standalone WebKit viewport nudge if visualViewport stays frozen while typing.
        if (win.navigator?.standalone === true && typeof win.setTimeout === 'function') {
            focusNudgeTimer = win.setTimeout(() => {
                focusNudgeTimer = 0;
                if (nudgedForFocus || keyboardOpen || !isEditableTarget(doc?.activeElement)) return;
                nudgedForFocus = true;
                try {
                    win.scrollTo?.(0, 1);
                    win.scrollTo?.(0, 0);
                } catch { /* ignore */ }
                measure();
                scheduleSettle([120, 300]);
            }, 240);
        }
    }

    function onFocusOut() {
        nudgedForFocus = false;
        clearFocusNudge();
        // iOS standalone PWAs sometimes finish keyboard dismissal 150-300ms after blur.
        scheduleSettle([120, 320]);
    }

    function onVisibility() {
        if (!doc?.hidden) {
            schedule();
            scheduleSettle([120, 350]);
        }
    }

    function onWindowResume() {
        schedule();
        scheduleSettle([120, 350]);
    }

    const vv = win.visualViewport;
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);
    win.addEventListener('resize', schedule);
    win.addEventListener('scroll', schedule, { passive: true });
    win.addEventListener('orientationchange', onOrientation);
    win.screen?.orientation?.addEventListener?.('change', onOrientation);
    win.addEventListener('focus', onWindowResume);
    win.addEventListener('pageshow', onWindowResume);
    doc?.addEventListener?.('focusin', onFocusIn, true);
    doc?.addEventListener?.('focusout', onFocusOut, true);
    doc?.addEventListener?.('visibilitychange', onVisibility);
    if (dockEl && typeof win.ResizeObserver === 'function') {
        dockObserver = new win.ResizeObserver(() => measureDock());
        dockObserver.observe(dockEl);
    }

    measure();
    measureDock();
    scheduleSettle([150]);

    return {
        sync() { measure(); measureDock(); },
        isKeyboardOpen: () => keyboardOpen,
        destroy() {
            if (rafId && win.cancelAnimationFrame) win.cancelAnimationFrame(rafId);
            clearFocusNudge();
            for (const id of settleTimers) win.clearTimeout?.(id);
            settleTimers.clear();
            dockObserver?.disconnect?.();
            dockObserver = null;
            vv?.removeEventListener('resize', schedule);
            vv?.removeEventListener('scroll', schedule);
            win.removeEventListener('resize', schedule);
            win.removeEventListener('scroll', schedule);
            win.removeEventListener('orientationchange', onOrientation);
            win.screen?.orientation?.removeEventListener?.('change', onOrientation);
            win.removeEventListener('focus', onWindowResume);
            win.removeEventListener('pageshow', onWindowResume);
            doc?.removeEventListener?.('focusin', onFocusIn, true);
            doc?.removeEventListener?.('focusout', onFocusOut, true);
            doc?.removeEventListener?.('visibilitychange', onVisibility);
        },
    };
}
