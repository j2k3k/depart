/**
 * Depart Gate Host-Code Pairing Screen.
 */
import {
    RECONNECT_URL,
    writeSavedAccount,
    broadcastAccountChanged,
} from '../../../../shared/lib/account-session.js';
import { API, post, friendlyError } from '../rpc.js';
import { LOGO_SVG, esc, mount, createFieldMessenger } from '../dom.js';
import { setupScreen } from './setup.js';

export function pairScreen({
    hasPasskeys = false,
    wrongHost = false,
    host = '',
    idleMinutes = 20,
    initialCode = '',
    onBack = null,
    onUnlocked = null,
} = {}) {
    const heading = wrongHost ? 'Pair this address' : 'Sign in with a host code';
    const subtitle = wrongHost
        ? `Your saved passkeys belong to a different address${host ? ` (not ${esc(host)})` : ''}. Run <span class="dgate_code">node bin/depart.mjs gate pair</span> on the host computer for a one-time code.`
        : 'Enter the one-time code from your host link, or run <span class="dgate_code">node bin/depart.mjs gate pair</span> on the host computer.';
    const root = mount(`
        ${LOGO_SVG}
        <h1>${heading}</h1>
        <p>${subtitle}</p>
        <form data-pair-form novalidate>
            <div class="dgate_field">
                <label for="dgate_code">Host sign-in code</label>
                <input id="dgate_code" class="dgate_input" type="text" autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="24" placeholder="XXXX-XXXX-XXXX-XXXX" required>
            </div>
            <div id="dgate_pair_msg" class="dgate_msg" role="alert" aria-live="assertive"></div>
            <button type="submit" class="dgate_btn dgate_primary" data-go="submit">Continue</button>
        </form>
        ${(hasPasskeys || typeof onBack === 'function') ? '<button type="button" class="dgate_btn dgate_link" data-go="back">Back to sign in</button>' : ''}`,
        { focusSelector: initialCode ? '' : '#dgate_code' },
    );
    const form = root.querySelector('[data-pair-form]');
    const input = root.querySelector('#dgate_code');
    const submitBtn = root.querySelector('[data-go="submit"]');
    const msg = root.querySelector('#dgate_pair_msg');
    const messenger = createFieldMessenger(msg, () => [input]);
    let busy = false;

    const submitCode = async (rawCode) => {
        if (busy) return;
        const code = String(rawCode || input.value || '').trim();
        if (!code) {
            messenger.error('Enter the 16-character code from your host.', [input]);
            input.focus();
            return;
        }
        busy = true;
        submitBtn.disabled = true;
        messenger.clear();
        try {
            const res = await post('/pair/verify', { code });
            writeSavedAccount(res);
            broadcastAccountChanged({ handle: res.handle || '', reason: 'pair' });
            // Transition in-place straight into passkey / password onboarding — zero iOS SW race.
            root.remove();
            setupScreen({
                idleMinutes: Number(res.idleMinutes) || idleMinutes || 20,
                username: res.username || '',
                handle: res.handle || '',
                role: res.role || 'member',
                hasPasskey: Boolean(res.hasPasskey),
                hasPassword: Boolean(res.hasPassword),
                passwordMinLength: Number(res.passwordMinLength) || 12,
                onDone: typeof onUnlocked === 'function'
                    ? (el, info) => onUnlocked(el, info || res)
                    : null,
            });
        } catch (error) {
            messenger.error(friendlyError(error), [input]);
            submitBtn.disabled = false;
            busy = false;
        }
    };

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        submitCode(input.value);
    });
    root.querySelector('[data-go="back"]')?.addEventListener('click', () => {
        if (typeof onBack === 'function') {
            root.remove();
            onBack();
        } else {
            location.replace(RECONNECT_URL);
        }
    });

    const cleanedInitial = String(initialCode || '').replace(/^#/, '').trim();
    if (!onBack && !onUnlocked && location.pathname === `${API}/pair` && (location.hash || location.search)) {
        try { history.replaceState(null, '', `${API}/pair`); } catch { /* ignore */ }
    }
    if (cleanedInitial) {
        let decoded = cleanedInitial;
        try { decoded = decodeURIComponent(cleanedInitial); } catch { /* ignore */ }
        input.value = decoded;
        submitCode(decoded);
    }
    return root;
}
