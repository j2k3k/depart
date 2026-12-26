/**
 * Gate Face ID Lock Cover, Fail-Closed Background Privacy Veil, Sign-Out Retry UI,
 * Account-Switch Watcher, and Gate Client Loader.
 */
import {
    RECONNECT_URL,
    writeSavedAccount,
    watchAccountSwitch,
    signOutGateSession,
} from '../../shared/lib/account-session.js';

export function isAppLocked({ includeHidden = false, gateCoverEl = null, appEl = null } = {}) {
    const doc = globalThis.document;
    const gateCover = gateCoverEl || doc?.getElementById?.('gateCover');
    const app = appEl || doc?.getElementById?.('app');
    return Boolean((includeHidden && doc?.hidden) || (gateCover && !gateCover.hidden) || app?.inert);
}

export function createGateUiController({
    appEl,
    gateCoverEl,
    storyListEl = null,
    store,
    getApi,
    getControllers,
    cleanupTransientStudios = null,
    getBootHandle = null,
    onUnlockedAccount = null,
    onAccountChanged = null,
    onResume,
}) {
    let lockInProgress = null;
    let foregroundCheck = null;
    let pendingResume = false;
    let coverRecoveryTimer = null;
    let gateClientMod = null;
    let visibilitySeq = 0;
    let bootAccountHandle = '';

    const coverActionsEl = gateCoverEl?.querySelector?.('#gateCoverActions') || null;
    const coverRetryBtn = gateCoverEl?.querySelector?.('#btnGateCoverRetry') || null;
    const coverReloadBtn = gateCoverEl?.querySelector?.('#btnGateCoverReload') || null;

    const activeBootHandle = () => (typeof getBootHandle === 'function' ? String(getBootHandle() || '').trim() : bootAccountHandle);

    async function loadGateClient() {
        if (!gateClientMod) gateClientMod = await import('/__gate/client.js');
        return gateClientMod;
    }

    function clearCoverRecoveryTimer() {
        if (coverRecoveryTimer) {
            clearTimeout(coverRecoveryTimer);
            coverRecoveryTimer = null;
        }
        if (coverActionsEl) coverActionsEl.hidden = true;
    }

    function scheduleCoverRecovery() {
        clearCoverRecoveryTimer();
        if (!coverActionsEl || document.hidden || gateCoverEl.hidden) return;
        coverRecoveryTimer = setTimeout(() => {
            coverRecoveryTimer = null;
            if (document.hidden || gateCoverEl.hidden) return;
            if (globalThis.document?.querySelector?.('.dgate')) return;
            coverActionsEl.hidden = false;
        }, 3000);
        coverRecoveryTimer?.unref?.();
    }

    function blurInsideApp() {
        const active = globalThis.document?.activeElement;
        if (active && appEl?.contains?.(active)) {
            try { active.blur?.(); } catch { /* ignore */ }
        }
    }

    function notifyForegroundReady() {
        if (typeof globalThis.Event === 'function' && typeof globalThis.window?.dispatchEvent === 'function') {
            globalThis.window.dispatchEvent(new Event('depart-foreground-ready'));
        }
    }

    function setGateCoverVisible(show) {
        gateCoverEl.hidden = !show;
        if (show) {
            blurInsideApp();
            appEl.inert = true;
            if (!document.hidden) scheduleCoverRecovery();
            else clearCoverRecoveryTimer();
        } else {
            clearCoverRecoveryTimer();
            if (!lockInProgress) {
                appEl.inert = false;
                if (!document.hidden) notifyForegroundReady();
            }
        }
    }

    function teardownForAccountExit() {
        gateCoverEl.hidden = false;
        blurInsideApp();
        appEl.inert = true;
        const c = getControllers?.() || {};
        try { c.extras?.disconnectEvents?.(); } catch { /* ignore */ }
        if (typeof cleanupTransientStudios === 'function') {
            try { cleanupTransientStudios({ clearVoiceSession: true }); } catch { /* ignore */ }
        } else {
            const ops = [
                () => c.turnWork?.cancel?.(),
                () => c.continueBuf?.reset?.(),
                () => c.extras?.clearSession?.(),
                () => c.voices?.clear?.(),
                () => c.library?.clearSession?.(),
                () => c.tools?.clearSession?.(),
                () => c.sceneDrawer?.clearSession?.(),
                () => (typeof c.painter?.clearSession === 'function' ? c.painter.clearSession() : c.painter?.hideUi?.()),
                () => c.renderer?.closeEditor?.(),
                () => c.composer?.close?.(),
                () => c.composer?.clearInput?.(),
            ];
            for (const op of ops) {
                try { op(); } catch { /* ignore */ }
            }
        }
        try { store.beginSession({}); } catch { /* ignore */ }
        try { storyListEl?.replaceChildren?.(); } catch { /* ignore */ }
    }

    function seedBootAccount(acct, { multiAccount = undefined } = {}) {
        if (!acct?.handle) return;
        bootAccountHandle = String(acct.handle).trim();
        const role = acct.role === 'member' ? 'member' : 'admin';
        store.setAccount({
            handle: bootAccountHandle,
            username: acct.username || (role === 'admin' ? 'admin' : bootAccountHandle),
            role,
            isAdmin: acct.isAdmin !== undefined ? Boolean(acct.isAdmin) : role === 'admin',
            multiAccount: multiAccount !== undefined ? Boolean(multiAccount) : store.state.account.multiAccount,
        });
        const api = getApi?.();
        api?.setAccountHandle?.(bootAccountHandle);
        if (api?.gateEnabled) writeSavedAccount({ handle: bootAccountHandle });
    }

    function hasAccountMismatch(candidateHandle) {
        const bootHandle = activeBootHandle();
        if (!bootHandle) return false;
        const nextHandle = String(candidateHandle || '').trim();
        // Fail closed: once a tab is bound to bootHandle, a missing or different handle MUST reload.
        return !nextHandle || nextHandle !== bootHandle;
    }

    function triggerAccountChangedReload() {
        setGateCoverVisible(true);
        if (typeof onAccountChanged === 'function') {
            onAccountChanged();
            return;
        }
        teardownForAccountExit();
        location.replace(RECONNECT_URL);
    }

    async function handleGateLocked(confirmedStatus = null) {
        if (lockInProgress) return lockInProgress;
        lockInProgress = (async () => {
            const { turnWork, continueBuf, voices, painter, extras } = getControllers?.() || {};
            // Privacy hide WITHOUT killing active host paint jobs!
            turnWork?.cancel?.();
            continueBuf?.cancel?.();
            voices?.stop?.();
            painter?.hideUi?.();
            extras?.disconnectEvents?.();
            extras?.clearSession?.();
            gateCoverEl.hidden = false;
            blurInsideApp();
            appEl.inert = true;
            let unlocked = null;
            try {
                const mod = await loadGateClient();
                unlocked = await mod.lockScreen(confirmedStatus);
            } catch {
                location.replace(RECONNECT_URL);
                return false;
            }
            let nextHandle = unlocked?.handle || '';
            let nextAccount = unlocked?.handle ? unlocked : null;
            if (!nextHandle) {
                const st = await getApi?.()?.checkGate?.().catch(() => null);
                nextHandle = st?.account?.handle || '';
                if (st?.account?.handle) nextAccount = st.account;
            }
            if (!nextHandle || hasAccountMismatch(nextHandle)) {
                // Fail closed: never lift gateCover without a confirmed matching account handle.
                triggerAccountChangedReload();
                return false;
            }
            if (!activeBootHandle() && nextAccount) {
                if (typeof onUnlockedAccount === 'function') onUnlockedAccount(nextAccount);
                else seedBootAccount(nextAccount);
            }
            if (!document.hidden) {
                clearCoverRecoveryTimer();
                gateCoverEl.hidden = true;
                appEl.inert = false;
                notifyForegroundReady();
                extras?.startEvents?.();
            }
            return true;
        })().finally(() => { lockInProgress = null; });
        return lockInProgress;
    }

    async function signOut() {
        const signingOutHandle = activeBootHandle() || store.state.account?.handle || '';
        teardownForAccountExit();
        const res = await signOutGateSession({ accountHandle: signingOutHandle, timeoutMs: 8000 });
        if (!res.ok) {
            // Keep gateCover up and do NOT navigate to /?reconnect=1 (which would auto-reenter via sw.js).
            gateCoverEl.innerHTML = '';
            const card = document.createElement('div');
            card.className = 'dep-empty';
            const heading = document.createElement('h1');
            heading.textContent = 'Could not finish signing out';
            const note = document.createElement('p');
            note.textContent = 'Depart could not reach the host to revoke your session. Check your connection and try again.';
            const actions = document.createElement('div');
            actions.className = 'dep-empty-actions';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'dep-btn dep-btn-primary';
            btn.textContent = 'Try signing out again';
            btn.addEventListener('click', () => { void signOut(); });
            actions.append(btn);
            card.append(heading, note, actions);
            gateCoverEl.appendChild(card);
            return false;
        }
        store.clearLastOpenedStory?.(signingOutHandle);
        location.replace(RECONNECT_URL);
        return true;
    }

    async function verifySessionAfterStreamDrop() {
        if (document.hidden || lockInProgress) return;
        const api = getApi?.();
        if (!api?.gateEnabled) return;
        let st = await api.checkGate().catch(() => null);
        if (!st && !document.hidden && !lockInProgress) {
            await new Promise((r) => setTimeout(r, 250));
            if (document.hidden || lockInProgress) return;
            st = await api.checkGate().catch(() => null);
        }
        if (document.hidden || lockInProgress || !st) return;
        if (st.locked) {
            await handleGateLocked(st);
        } else if (hasAccountMismatch(st.account?.handle)) {
            triggerAccountChangedReload();
        }
    }

    async function checkGateOnForeground({ force = false, resume = false } = {}) {
        if (resume) pendingResume = true;
        const api = getApi?.();
        if (!api?.gateEnabled) {
            if (!lockInProgress && !document.hidden) {
                const shouldResume = pendingResume;
                pendingResume = false;
                setGateCoverVisible(false);
                if (shouldResume) onResume?.();
            }
            return;
        }
        // Coalesce rapid iOS resume events (visibilitychange + pageshow + focus) onto the active check
        // so one event never cancels another and strands #gateCover visible.
        if (foregroundCheck) {
            if (force && gateCoverEl.hidden) setGateCoverVisible(true);
            return foregroundCheck;
        }
        const mySeq = ++visibilitySeq;
        let run = null;
        run = (async () => {
            try {
                if (force || !gateCoverEl.hidden) {
                    setGateCoverVisible(true);
                    if (lockInProgress) {
                        const sameAccount = await lockInProgress;
                        if (sameAccount === false || document.hidden || visibilitySeq !== mySeq) return;
                    }
                    let st = null;
                    try { st = await api.checkGate(); } catch { st = null; }
                    if (document.hidden || visibilitySeq !== mySeq) return;
                    // On iOS PWA wake, the first fetch can fail immediately while WebKit resets stale sockets.
                    if (!st) {
                        await new Promise((r) => setTimeout(r, 300));
                        if (document.hidden || visibilitySeq !== mySeq) return;
                        try { st = await api.checkGate(); } catch { st = null; }
                        if (document.hidden || visibilitySeq !== mySeq) return;
                    }
                    if (!st || st.locked) {
                        const sameAccount = await handleGateLocked(st || undefined);
                        if (sameAccount === false || document.hidden || visibilitySeq !== mySeq) return;
                    } else if (hasAccountMismatch(st.account?.handle)) {
                        triggerAccountChangedReload();
                        return;
                    }
                }
                if (!lockInProgress && !document.hidden && visibilitySeq === mySeq) {
                    const shouldResume = pendingResume;
                    pendingResume = false;
                    setGateCoverVisible(false);
                    if (shouldResume) onResume?.();
                }
            } finally {
                if (foregroundCheck === run) foregroundCheck = null;
            }
        })();
        foregroundCheck = run;
        return run;
    }

    function engagePrivacyVeil(controllers) {
        if (getApi?.()?.gateEnabled || store.state.session.tryId) {
            controllers.painter?.hideUi?.();
            controllers.extras?.closeFinder?.();
            setGateCoverVisible(true);
        }
    }

    const onVisibilityChange = () => {
        if (document.hidden) {
            visibilitySeq++;
            foregroundCheck = null;
            clearCoverRecoveryTimer();
            const controllers = getControllers?.() || {};
            controllers.turnWork?.cancel?.();
            controllers.continueBuf?.cancel?.();
            controllers.voices?.stop?.();
            engagePrivacyVeil(controllers);
            return;
        }
        void checkGateOnForeground({ force: true, resume: true });
    };

    const onPageHide = () => {
        visibilitySeq++;
        foregroundCheck = null;
        clearCoverRecoveryTimer();
        const controllers = getControllers?.() || {};
        controllers.continueBuf?.reset?.();
        engagePrivacyVeil(controllers);
    };

    const onPageShow = (e) => {
        if (document.hidden) return;
        void checkGateOnForeground({ force: Boolean(e?.persisted), resume: false });
    };

    const onFocus = () => {
        if (document.hidden || gateCoverEl.hidden) return;
        void checkGateOnForeground({ force: false, resume: true });
    };

    const onCoverRetry = () => {
        clearCoverRecoveryTimer();
        foregroundCheck = null;
        void checkGateOnForeground({ force: true, resume: true });
    };
    const onCoverReload = () => { location.replace(RECONNECT_URL); };

    const onActivity = () => getApi?.()?.touchGate?.();

    coverRetryBtn?.addEventListener?.('click', onCoverRetry);
    coverReloadBtn?.addEventListener?.('click', onCoverReload);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);
    for (const evt of ['pointerdown', 'keydown', 'scroll']) {
        window.addEventListener(evt, onActivity, { passive: true, capture: true });
    }

    const stopAccountWatch = watchAccountSwitch({
        getExpectedHandle: () => (getApi?.()?.gateEnabled ? activeBootHandle() : ''),
        onChanged: triggerAccountChangedReload,
    });

    function destroy() {
        clearCoverRecoveryTimer();
        stopAccountWatch();
        coverRetryBtn?.removeEventListener?.('click', onCoverRetry);
        coverReloadBtn?.removeEventListener?.('click', onCoverReload);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
        window.removeEventListener('focus', onFocus);
        for (const evt of ['pointerdown', 'keydown', 'scroll']) {
            window.removeEventListener(evt, onActivity, { capture: true });
        }
    }

    async function confirmFresh(subtitle) {
        const api = getApi?.();
        if (!api?.gateEnabled) return true;
        try {
            const mod = await loadGateClient();
            const res = await mod.confirmFresh(subtitle);
            if (!res) return false;
            if (typeof res === 'object' && res.handle && hasAccountMismatch(res.handle)) {
                triggerAccountChangedReload();
                return false;
            }
            return true;
        } catch {
            return false;
        }
    }

    return {
        loadGateClient,
        handleGateLocked,
        confirmFresh,
        verifySessionAfterStreamDrop,
        seedBootAccount,
        getBootHandle: activeBootHandle,
        signOut,
        teardownForAccountExit,
        triggerAccountChangedReload,
        destroy,
    };
}
