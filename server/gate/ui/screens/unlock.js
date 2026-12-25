/**
 * Depart Gate Unified Lock / Sign-In Screen (standalone page or in-app cover).
 */
import {
    readSavedAccount,
    writeSavedAccount,
    broadcastAccountChanged,
} from '../../../../shared/lib/account-session.js';
import { AUTH_LABEL, faceIdSupported, post, unlockWithFaceId, friendlyError } from '../rpc.js';
import { LOGO_SVG, esc, mount, passwordFieldHtml, createFieldMessenger } from '../dom.js';
import { pairScreen } from './pair.js';

export function unlockScreen(opts) {
    const {
        setup = false,
        password = false,
        hasPasskeys = true,
        expandPassword = false,
        host = '',
        onUnlocked,
        onCancel = null,
        heading: customHeading = '',
        subtitle: customSubtitle = '',
        auto = false,
    } = opts;
    const savedAccount = readSavedAccount();

    const openPairInPlace = (el, controllers = [], pairOpts = {}) => {
        for (const ctl of controllers) {
            try { ctl?.abort(); } catch { /* ignore */ }
        }
        el.remove();
        pairScreen({
            hasPasskeys: !setup && Boolean(hasPasskeys) && !pairOpts.wrongHost,
            wrongHost: Boolean(pairOpts.wrongHost),
            host,
            onBack: () => unlockScreen({ ...opts, auto: false }),
            onUnlocked,
        });
    };

    if (setup) {
        const root = mount(`
            ${LOGO_SVG}
            <h1>Set up Depart</h1>
            <p>Run <span class="dgate_code">node bin/depart.mjs gate pair</span> on the host computer for a one-time sign-in link, then set up ${esc(AUTH_LABEL)} or a password.</p>
            <button type="button" class="dgate_btn dgate_primary" data-go="pair">Pair with a host code</button>`);
        root.querySelector('[data-go="pair"]').addEventListener('click', () => openPairInPlace(root));
        return root;
    }

    const browserCanPasskey = faceIdSupported();
    const canPasskey = browserCanPasskey && Boolean(hasPasskeys);
    const showPassword = Boolean(password);
    const pwInitiallyOpen = Boolean(showPassword && (expandPassword || !canPasskey));
    const heading = customHeading || (savedAccount ? 'Session locked' : 'Sign in to Depart');
    const subtitle = customSubtitle || (savedAccount
        ? 'Your session timed out — your host and story are still running.'
        : (canPasskey && showPassword
            ? `Sign in with ${AUTH_LABEL}, your password, or a sign-in link from the host.`
            : (showPassword
                ? 'Sign in with your username and password, or a sign-in link from the host.'
                : `Sign in with ${AUTH_LABEL} or a sign-in link from the host.`)));

    const root = mount(`
        ${LOGO_SVG}
        <h1>${esc(heading)}</h1>
        <p>${esc(subtitle)}</p>
        ${canPasskey ? `<button type="button" class="dgate_btn dgate_primary" data-go="faceid">${savedAccount ? 'Unlock' : 'Sign in'} with ${esc(AUTH_LABEL)}</button>` : ''}
        <div id="dgate_unlock_msg" class="dgate_msg" role="alert" aria-live="assertive"></div>
        ${showPassword ? `
            <button type="button" class="dgate_btn ${canPasskey ? 'dgate_secondary' : 'dgate_primary'}" data-go="toggle-pw" aria-expanded="${pwInitiallyOpen}" aria-controls="dgate_pw_panel"${pwInitiallyOpen ? ' hidden' : ''}>Use username &amp; password</button>
            <div id="dgate_pw_panel" class="dgate_panel" ${pwInitiallyOpen ? '' : 'hidden'}>
                <form method="post" action="/__gate/password/verify" data-pw-form novalidate>
                    <div class="dgate_field">
                        <label for="dgate_user">Username</label>
                        <input id="dgate_user" name="username" class="dgate_text_input" type="text" autocomplete="username webauthn" autocapitalize="none" autocorrect="off" spellcheck="false" value="" required>
                    </div>
                    ${passwordFieldHtml({
                        id: 'dgate_pass',
                        name: 'password',
                        label: 'Password',
                        autocomplete: 'current-password',
                        toggleLabel: 'Show password',
                    })}
                    <button type="submit" class="dgate_btn dgate_primary" data-go="pw-submit">Sign in</button>
                    <p class="dgate_hint center">Ask whoever runs this Depart for a new sign-in link.</p>
                </form>
            </div>` : ''}
        ${onCancel ? '<button type="button" class="dgate_btn dgate_link" data-go="cancel">Cancel</button>' : '<button type="button" class="dgate_btn dgate_link" data-go="pair">Have a sign-in link or host code?</button>'}`,
        { focusSelector: pwInitiallyOpen ? '#dgate_user' : '' },
    );

    const faceIdBtn = root.querySelector('[data-go="faceid"]');
    const msg = root.querySelector('#dgate_unlock_msg');
    const togglePwBtn = root.querySelector('[data-go="toggle-pw"]');
    const pwPanel = root.querySelector('#dgate_pw_panel');
    const pwForm = root.querySelector('[data-pw-form]');
    const userInput = root.querySelector('#dgate_user');
    const passInput = root.querySelector('#dgate_pass');
    const pwSubmitBtn = root.querySelector('[data-go="pw-submit"]');

    let busy = false;
    let settled = false;
    let modalCtl = null;
    let condCtl = null;

    const messenger = createFieldMessenger(msg, () => [userInput, passInput]);

    const abortPasskey = ({ includeModal = true } = {}) => {
        if (condCtl) {
            const c = condCtl;
            condCtl = null;
            try { c.abort(); } catch { /* ignore */ }
        }
        if (includeModal && modalCtl) {
            const m = modalCtl;
            modalCtl = null;
            busy = false;
            try { m.abort(); } catch { /* ignore */ }
            if (faceIdBtn?.isConnected && !settled) faceIdBtn.disabled = false;
        }
    };

    const finishUnlock = (res, label = 'Unlocked.') => {
        if (settled || !root.isConnected) return;
        settled = true;
        abortPasskey();
        pwForm?.remove();
        messenger.ok(label);
        onUnlocked(root, res);
    };

    root.querySelector('[data-go="cancel"]')?.addEventListener('click', () => {
        if (settled) return;
        settled = true;
        abortPasskey();
        onCancel?.(root);
    });

    const startConditionalPasskey = async () => {
        if (!canPasskey || !showPassword || !pwPanel || pwPanel.hidden || !userInput || settled || busy) return;
        if (typeof PublicKeyCredential?.isConditionalMediationAvailable !== 'function') return;
        abortPasskey({ includeModal: false });
        const ctl = typeof AbortController === 'function' ? new AbortController() : null;
        condCtl = ctl;
        const available = await PublicKeyCredential.isConditionalMediationAvailable().catch(() => false);
        if (!available || condCtl !== ctl || !root.isConnected || pwPanel.hidden || busy || settled || ctl?.signal?.aborted) {
            if (condCtl === ctl) condCtl = null;
            return;
        }
        try {
            const res = await unlockWithFaceId({ signal: ctl?.signal || null, conditional: true });
            if (settled || busy || condCtl !== ctl || pwPanel.hidden || ctl?.signal?.aborted || !root.isConnected) return;
            finishUnlock(res, 'Unlocked.');
        } catch {
            // Silent on abort, timeout, or pair-needed during passive conditional autofill.
        } finally {
            if (condCtl === ctl) condCtl = null;
        }
    };

    const attemptFaceId = async (quiet) => {
        if (busy || settled || !faceIdBtn) return;
        abortPasskey({ includeModal: false });
        busy = true;
        faceIdBtn.disabled = true;
        if (!quiet) messenger.clear();
        const ctl = typeof AbortController === 'function' ? new AbortController() : { abort() {} };
        modalCtl = ctl;
        try {
            const res = await unlockWithFaceId({ signal: ctl.signal || null, conditional: false });
            if (settled || ctl.signal?.aborted || !root.isConnected) return;
            finishUnlock(res, 'Unlocked.');
        } catch (error) {
            if (settled || !root.isConnected || ctl.signal?.aborted) return;
            if (error?.status === 409 && error?.data?.code === 'pair-needed') {
                settled = true;
                openPairInPlace(root, [modalCtl, condCtl], { wrongHost: Boolean(error.data.wrongHost) });
                return;
            }
            if (!quiet) messenger.error(friendlyError(error));
        } finally {
            if (modalCtl === ctl) {
                modalCtl = null;
                busy = false;
                if (faceIdBtn.isConnected && !settled) faceIdBtn.disabled = false;
            }
        }
    };

    faceIdBtn?.addEventListener('click', () => attemptFaceId(false));

    togglePwBtn?.addEventListener('click', () => {
        if (!pwPanel) return;
        abortPasskey();
        pwPanel.hidden = false;
        togglePwBtn.hidden = true;
        togglePwBtn.setAttribute('aria-expanded', 'true');
        (userInput?.value ? passInput : userInput)?.focus();
        void startConditionalPasskey();
    });

    pwForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (modalCtl) abortPasskey();
        if (busy || settled) return;
        const username = String(userInput?.value || '').trim();
        const pw = String(passInput?.value || '');
        if (!username || !pw) {
            messenger.error('Enter your username and password.', [!username ? userInput : null, !pw ? passInput : null]);
            (!username ? userInput : passInput)?.focus();
            return;
        }
        abortPasskey({ includeModal: false });
        busy = true;
        if (pwSubmitBtn) pwSubmitBtn.disabled = true;
        if (faceIdBtn) faceIdBtn.disabled = true;
        messenger.clear();
        try {
            const res = await post('/password/verify', { username, password: pw });
            if (settled || !root.isConnected) return;
            writeSavedAccount(res);
            broadcastAccountChanged({ handle: res.handle || '', reason: 'password' });
            finishUnlock(res, 'Signed in.');
        } catch (error) {
            if (settled || !root.isConnected) return;
            messenger.error(friendlyError(error), [userInput, passInput]);
            if (pwSubmitBtn) pwSubmitBtn.disabled = false;
            if (faceIdBtn) faceIdBtn.disabled = false;
            busy = false;
        }
    });

    root.querySelector('[data-go="pair"]')?.addEventListener('click', () => openPairInPlace(root, [modalCtl, condCtl]));

    if (!canPasskey && !showPassword) {
        messenger.error(browserCanPasskey
            ? 'No passkey is registered for this host yet. Use a sign-in link or host code instead.'
            : `This browser can't use ${AUTH_LABEL} here. Use a sign-in link or host code instead.`);
    } else if (auto && savedAccount && canPasskey && !pwInitiallyOpen && document.visibilityState === 'visible') {
        attemptFaceId(true);
    } else if (canPasskey && pwInitiallyOpen) {
        void startConditionalPasskey();
    }
    return root;
}
