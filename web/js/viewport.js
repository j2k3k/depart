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
 *  - Recovers from the iOS standalone `WebApp.app` UIProcess keyboard-inset freeze (where both
 *    `visualViewport.height` and `window.innerHeight` stay frozen at full screen height after
 *    app-switching or Face ID sheets): auto-calibrates real per-geometry keyboard height whenever
 *    WebKit reports it, engages a phone-only calibrated fallback if a keyboard-opening control stays
 *    focused for 280ms with zero viewport shrink, debounces `focusout` by 100ms to prevent chip-tap
 *    bounce, scrolls focused sheet/modal inputs into view, and yields in 0ms whenever WebKit recovers.
 *  - Distinguishes mobile software keyboards from desktop window resizes and orientation / Split View
 *    width changes so `.kb-open` never gets stuck on desktop or after rotation.
 */

import { readIosStandaloneScreenHeight } from '../../shared/lib/theme-tokens.js';

const KB_CAL_STORAGE_KEY = 'depart_ios_kb_v1';
const KB_FALLBACK_ARM_MS = 280;
const KB_FALLBACK_RELEASE_MS = 100;
const KB_FALLBACK_CUSHION = 8;
const KEYBOARD_INPUT_TYPES = new Set(['text', 'search', 'password', 'email', 'url', 'tel', 'number']);

export function opensSoftwareKeyboard(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.isConnected === false || el.disabled || el.readOnly || el.inert) return false;
    const roAttr = el.getAttribute?.('readonly');
    if (roAttr !== null && roAttr !== undefined) return false;
    if (String(el.inputMode || el.getAttribute?.('inputmode') || '').toLowerCase() === 'none') return false;
    if (el.closest?.('[inert], [hidden]')) return false;
    if (el.isContentEditable === true) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
        const type = String(el.type || el.getAttribute?.('type') || 'text').toLowerCase();
        return KEYBOARD_INPUT_TYPES.has(type);
    }
    return false;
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

function readScreenGeometry(win) {
    const sw = Math.round(Number(win.screen?.width) || 0);
    const sh = Math.round(Number(win.screen?.height) || 0);
    const iw = Math.round(win.visualViewport?.width || win.innerWidth || 0);
    const ih = Math.round(win.innerHeight || win.visualViewport?.height || 0);
    const isLandscape = iw > 0 && ih > 0 ? iw > ih : false;
    const shortSide = sw && sh ? Math.min(sw, sh) : Math.min(iw, ih);
    const longSide = sw && sh ? Math.max(sw, sh) : Math.max(iw, ih);
    const orientedW = isLandscape ? longSide : shortSide;
    const orientedH = isLandscape ? shortSide : longSide;
    return {
        shortSide,
        isLandscape,
        orientedW,
        orientedH,
        key: (orientedW > 0 && orientedH > 0) ? `${orientedW}x${orientedH}` : '',
    };
}

function isIosStandalonePhone(win, geom) {
    if (win.navigator?.standalone !== true) return false;
    const coarse = win.matchMedia ? Boolean(win.matchMedia('(pointer: coarse)')?.matches) : true;
    if (!coarse) return false;
    return geom.shortSide > 0 && geom.shortSide <= 500;
}

function estimateFallbackKbHeight(baseH, isLandscape) {
    if (isLandscape) return Math.round(Math.max(180, Math.min(baseH * 0.62, baseH * 0.57)));
    if (baseH <= 680) return 260;
    if (baseH <= 750) return 275;
    if (baseH <= 880) return 336;
    return 346;
}

function loadCalibratedKbMap(storage) {
    const map = new Map();
    if (!storage) return map;
    try {
        const raw = storage.getItem(KB_CAL_STORAGE_KEY);
        if (!raw) return map;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
        for (const [k, v] of Object.entries(parsed)) {
            if (!/^\d{3,4}x\d{3,4}$/.test(k)) continue;
            const n = Math.round(Number(v));
            if (Number.isFinite(n) && n >= 140 && n <= 520) map.set(k, n);
        }
    } catch { /* ignore storage restrictions */ }
    return map;
}

export function bindViewport({ appEl, scrollEl, win = globalThis, storage = undefined, canPersist = null } = {}) {
    if (!appEl || !win) return { sync() {}, destroy() {}, isKeyboardOpen: () => false, getLastFocusSnapshot: () => null };

    const doc = win.document || (typeof document !== 'undefined' ? document : null);
    const resolvedStorage = storage !== undefined
        ? storage
        : (() => { try { return win.localStorage ?? null; } catch { return null; } })();
    const allowPersist = typeof canPersist === 'function' ? canPersist : () => true;
    const calibratedKb = loadCalibratedKbMap(resolvedStorage);
    const persistedKb = new Map(calibratedKb);

    let lastWidth = Math.round(win.visualViewport?.width || win.innerWidth || 0);
    let baselineHeight = Math.max(win.innerHeight || 0, win.visualViewport?.height || 0);
    let keyboardOpen = false;
    let realKeyboardOpen = false;
    let fallbackActive = false;
    let lastAppH = -1;
    let lastFullH = -1;
    let lastAppY = -1;
    let lastDockH = -1;
    let rafId = 0;
    let fallbackArmTimer = 0;
    let fallbackReleaseTimer = 0;
    let focusSnapshotTimer = 0;
    let lastFocusSnapshot = null;
    const settleTimers = new Set();
    const dockEl = appEl.querySelector?.('#depDock') || null;
    let dockObserver = null;

    function applyVar(name, value) {
        if (appEl.style.getPropertyValue?.(name) !== value) {
            appEl.style.setProperty(name, value);
        }
        const rootStyle = doc?.documentElement?.style;
        if (rootStyle?.setProperty && rootStyle.getPropertyValue?.(name) !== value) {
            rootStyle.setProperty(name, value);
        }
    }

    function measureDock() {
        if (!dockEl || typeof dockEl.getBoundingClientRect !== 'function') return;
        const h = Math.ceil(dockEl.getBoundingClientRect().height || 0);
        if (h !== lastDockH) {
            lastDockH = h;
            applyVar('--dep-dock-h', `${h}px`);
        }
    }

    function clearFallbackTimers() {
        if (fallbackArmTimer) {
            win.clearTimeout?.(fallbackArmTimer);
            fallbackArmTimer = 0;
        }
        if (fallbackReleaseTimer) {
            win.clearTimeout?.(fallbackReleaseTimer);
            fallbackReleaseTimer = 0;
        }
    }

    function clearFocusSnapshotTimer() {
        if (focusSnapshotTimer) {
            win.clearTimeout?.(focusSnapshotTimer);
            focusSnapshotTimer = 0;
        }
    }

    function recordCalibratedKb(geom, kbHeight, baseH) {
        if (!geom.key || !isIosStandalonePhone(win, geom)) return;
        const rounded = Math.round(kbHeight);
        const maxPlausible = Math.round(baseH * 0.72);
        if (!Number.isFinite(rounded) || rounded < 140 || rounded > maxPlausible || rounded > 520) return;
        calibratedKb.set(geom.key, rounded);
        if (!resolvedStorage || !allowPersist()) return;
        const prev = persistedKb.get(geom.key);
        if (prev !== undefined && Math.abs(prev - rounded) < 2) return;
        persistedKb.set(geom.key, rounded);
        while (persistedKb.size > 4) {
            persistedKb.delete(persistedKb.keys().next().value);
        }
        try {
            resolvedStorage.setItem(KB_CAL_STORAGE_KEY, JSON.stringify(Object.fromEntries(persistedKb)));
        } catch { /* ignore storage quota */ }
    }

    function ensureFocusedInputVisible(visibleH) {
        const active = doc?.activeElement;
        if (!opensSoftwareKeyboard(active)) return;
        const sheetHost = active.closest?.('.dep-sheet-body, .dep-modal-body');
        if (!sheetHost) return;
        const rect = typeof active.getBoundingClientRect === 'function' ? active.getBoundingClientRect() : null;
        if (!rect || rect.bottom > visibleH - 12 || rect.top < 0) {
            active.scrollIntoView?.({ block: 'nearest' });
        }
    }

    function captureFocusSnapshot() {
        const vv = win.visualViewport;
        const geom = readScreenGeometry(win);
        const cal = geom.key ? (calibratedKb.get(geom.key) || 0) : 0;
        lastFocusSnapshot = {
            at: Date.now(),
            innerH: Math.round(Number(win.innerHeight) || 0),
            vvH: vv && Number.isFinite(vv.height) ? Math.round(vv.height) : null,
            vvOffsetTop: vv && Number.isFinite(vv.offsetTop) ? Math.round(vv.offsetTop) : null,
            baselineH: Math.round(baselineHeight),
            appH: lastAppH > 0 ? lastAppH : null,
            kbOpen: keyboardOpen,
            fallbackUsed: fallbackActive,
            calibratedKbH: cal || null,
        };
    }

    function measure({ forceScrollFocused = false } = {}) {
        const vv = win.visualViewport;
        const activeEditable = opensSoftwareKeyboard(doc?.activeElement);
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
        const geom = readScreenGeometry(win);

        // Compensate ONLY small non-keyboard iOS standalone chin shortfalls (<= max(safeTop+16, 90px)).
        const vvShrunkInsideLayout = Boolean(vv && win.innerHeight && (win.innerHeight - vv.height) > 120);
        const chinThreshold = Math.max(safeTop + 16, 90);
        const chinGap = iosScreenH > rawH ? (iosScreenH - rawH) : 0;
        const rawEffectiveH = (!vvShrunkInsideLayout && chinGap > 0 && chinGap <= chinThreshold) ? iosScreenH : rawH;
        const fullH = Math.max(rawEffectiveH, iosScreenH || 0, win.innerHeight || 0);

        if (widthChanged) {
            baselineHeight = Math.max(rawEffectiveH, iosScreenH || 0);
        } else if (rawEffectiveH > baselineHeight) {
            baselineHeight = rawEffectiveH;
        }

        const rawHeightDrop = baselineHeight - rawEffectiveH;
        const hasCoarsePointer = Boolean(win.matchMedia?.('(pointer: coarse)')?.matches);
        const realKbNow = rawHeightDrop > 120 && (
            vvShrunkInsideLayout
            || (activeEditable && (hasCoarsePointer || !win.matchMedia))
        );
        realKeyboardOpen = realKbNow;

        let effectiveH = rawEffectiveH;
        let kbNow = realKbNow;

        if (realKbNow) {
            // Real WebKit keyboard resize arrived: yield immediately from any synthetic fallback and calibrate.
            fallbackActive = false;
            clearFallbackTimers();
            if (activeEditable && isUnzoomed) {
                recordCalibratedKb(geom, rawHeightDrop, baselineHeight);
            }
        } else if (fallbackActive) {
            const allowFallback = activeEditable && isUnzoomed && isIosStandalonePhone(win, geom);
            if (!allowFallback && !fallbackReleaseTimer) {
                fallbackActive = false;
            } else if (isUnzoomed && isIosStandalonePhone(win, geom)) {
                const cal = geom.key ? (calibratedKb.get(geom.key) || 0) : 0;
                const kbH = (cal > 0 ? cal : estimateFallbackKbHeight(baselineHeight, geom.isLandscape)) + KB_FALLBACK_CUSHION;
                const minVisible = geom.isLandscape ? 140 : 200;
                effectiveH = Math.max(minVisible, baselineHeight - kbH);
                kbNow = (baselineHeight - effectiveH) > 120;
            }
        }

        // Desktop window shrunk vertically (not a software keyboard): adopt new height as baseline.
        if (!kbNow && rawHeightDrop > 0 && !vvShrunkInsideLayout && !activeEditable) {
            baselineHeight = Math.max(rawEffectiveH, iosScreenH || 0);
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
        if (nextH === lastAppH && nextFullH === lastFullH && nextY === lastAppY && !changed && !widthChanged) {
            if (forceScrollFocused && kbNow) ensureFocusedInputVisible(nextH);
            return;
        }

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
        if ((changed && kbNow) || (forceScrollFocused && kbNow)) {
            ensureFocusedInputVisible(nextH);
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
        fallbackActive = false;
        clearFallbackTimers();
        lastAppH = -1;
        lastFullH = -1;
        lastAppY = -1;
        schedule();
        scheduleSettle([150, 350]);
    }

    function onFocusIn(e) {
        const target = e?.target || doc?.activeElement;
        if (!opensSoftwareKeyboard(target)) return;
        // Cancel any pending debounced focusout teardown so chip taps or input switches never bounce.
        if (fallbackReleaseTimer) {
            win.clearTimeout?.(fallbackReleaseTimer);
            fallbackReleaseTimer = 0;
        }
        if (fallbackArmTimer) {
            win.clearTimeout?.(fallbackArmTimer);
            fallbackArmTimer = 0;
        }
        schedule();
        // iOS standalone PWAs often drop or delay visualViewport.resize during the keyboard animation.
        scheduleSettle([60, 180, 350, 600]);
        if (fallbackActive) {
            measure({ forceScrollFocused: true });
        } else if (typeof win.setTimeout === 'function' && isIosStandalonePhone(win, readScreenGeometry(win))) {
            fallbackArmTimer = win.setTimeout(() => {
                fallbackArmTimer = 0;
                if (realKeyboardOpen || !opensSoftwareKeyboard(doc?.activeElement)) return;
                if (!isIosStandalonePhone(win, readScreenGeometry(win))) return;
                fallbackActive = true;
                measure({ forceScrollFocused: true });
                captureFocusSnapshot();
            }, KB_FALLBACK_ARM_MS);
        }
        clearFocusSnapshotTimer();
        if (typeof win.setTimeout === 'function') {
            focusSnapshotTimer = win.setTimeout(() => {
                focusSnapshotTimer = 0;
                captureFocusSnapshot();
            }, 400);
        }
    }

    function onFocusOut() {
        if (fallbackArmTimer) {
            win.clearTimeout?.(fallbackArmTimer);
            fallbackArmTimer = 0;
        }
        if (fallbackActive) {
            if (fallbackReleaseTimer) win.clearTimeout?.(fallbackReleaseTimer);
            if (typeof win.setTimeout === 'function') {
                fallbackReleaseTimer = win.setTimeout(() => {
                    fallbackReleaseTimer = 0;
                    if (opensSoftwareKeyboard(doc?.activeElement)) return;
                    fallbackActive = false;
                    measure();
                }, KB_FALLBACK_RELEASE_MS);
            } else {
                fallbackActive = false;
                measure();
            }
        }
        // iOS standalone PWAs sometimes finish keyboard dismissal 150-300ms after blur.
        scheduleSettle([120, 320]);
    }

    function onVisibility() {
        if (doc?.hidden) {
            clearFallbackTimers();
            clearFocusSnapshotTimer();
            fallbackActive = false;
            return;
        }
        lastAppH = -1;
        lastFullH = -1;
        lastAppY = -1;
        schedule();
        scheduleSettle([120, 350]);
    }

    function onWindowResume() {
        lastAppH = -1;
        lastFullH = -1;
        lastAppY = -1;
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
    win.addEventListener('depart-foreground-ready', onWindowResume);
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
        sync() {
            lastAppH = -1;
            lastFullH = -1;
            lastAppY = -1;
            measure();
            measureDock();
        },
        isKeyboardOpen: () => keyboardOpen,
        getLastFocusSnapshot: () => (lastFocusSnapshot ? { ...lastFocusSnapshot } : null),
        destroy() {
            if (rafId && win.cancelAnimationFrame) win.cancelAnimationFrame(rafId);
            clearFallbackTimers();
            clearFocusSnapshotTimer();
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
            win.removeEventListener('depart-foreground-ready', onWindowResume);
            doc?.removeEventListener?.('focusin', onFocusIn, true);
            doc?.removeEventListener?.('focusout', onFocusOut, true);
            doc?.removeEventListener?.('visibilitychange', onVisibility);
        },
    };
}
