/**
 * Depart Gate Setup Screen (post-pairing passkey or password enrollment).
 */
import { RECONNECT_URL, watchAccountSwitch } from '../../../../shared/lib/account-session.js';
import { API, AUTH_LABEL, faceIdSupported, post, addFaceId, friendlyError } from '../rpc.js';
import {
    LOGO_SVG,
    esc,
    minutesText,
    mount,
    newPasswordFieldsHtml,
    validateNewPasswordPair,
    createFieldMessenger,
} from '../dom.js';

export function setupScreen({
    idleMinutes = 20,
    username = '',
    handle = '',
    role = 'member',
    hasPasskey = false,
    hasPassword = false,
    passwordMinLength = 12,
    onDone = null,
} = {}) {
    // Strip any stray fragment/query (e.g. invite codes) from the URL bar only when mounted standalone.
    if (!onDone && location.pathname === `${API}/setup` && (location.hash || location.search)) {
        try { history.replaceState(null, '', `${API}/setup`); } catch { /* ignore */ }
    }
    const minLen = Math.max(4, Math.min(128, Number(passwordMinLength) || 12));
    let enrolledPasskey = Boolean(hasPasskey);
    let configuredPassword = Boolean(hasPassword);
    const stopWatch = typeof onDone === 'function'
        ? () => {}
        : watchAccountSwitch({
            getExpectedHandle: () => handle,
            onChanged: () => location.replace(RECONNECT_URL),
        });
    const finish = () => {
        stopWatch();
        if (typeof onDone === 'function') onDone(root, { username, handle, role });
        else location.replace(RECONNECT_URL);
    };
    const root = mount(`
        ${LOGO_SVG}
        <h1>${username ? `Welcome, ${esc(username)}` : 'Choose how you sign in'}</h1>
        ${username ? `<div class="dgate_badge">Account: <strong>${esc(username)}</strong> (${esc(role)})</div>` : ''}
        <p>Set up ${esc(AUTH_LABEL)} or a password so you can unlock Depart after ${esc(minutesText(idleMinutes || 20))} without use.</p>
        ${faceIdSupported() ? `<button type="button" class="dgate_btn dgate_primary" data-go="add">Turn on ${esc(AUTH_LABEL)}</button>` : ''}
        <button type="button" class="dgate_btn ${faceIdSupported() ? 'dgate_secondary' : 'dgate_primary'}" data-go="toggle-pw" aria-expanded="${!faceIdSupported()}" aria-controls="dgate_setup_pw">${configuredPassword ? 'Change password' : 'Set a password instead'}</button>
        <div id="dgate_setup_pw" class="dgate_panel" ${faceIdSupported() ? 'hidden' : ''}>
            <form method="post" action="/__gate/password/set" data-setup-pw-form novalidate>
                ${username ? `<input type="text" name="username" autocomplete="username" value="${esc(username)}" readonly class="dgate_sr" tabindex="-1" aria-hidden="true">` : ''}
                ${newPasswordFieldsHtml({
                    newId: 'dgate_new_pw',
                    confirmId: 'dgate_confirm_pw',
                    minLen,
                    hint: `At least ${minLen} characters. Spaces and passphrases are welcome.`,
                    newToggleLabel: 'Show password',
                    confirmLabel: 'Confirm password',
                })}
                <button type="submit" class="dgate_btn dgate_primary" data-go="save-pw">Save password</button>
            </form>
        </div>
        <div id="dgate_setup_msg" class="dgate_msg" role="alert" aria-live="assertive"></div>
        <div id="dgate_skip_warn" class="dgate_warn" hidden>
            <span>Without ${esc(AUTH_LABEL)} or a password, you'll need a new sign-in link from the host next time your session locks.</span>
            <button type="button" class="dgate_btn dgate_secondary" data-go="skip-confirm">Continue anyway</button>
        </div>
        <button type="button" class="dgate_btn dgate_primary" data-go="enter" hidden>Open Depart</button>
        <button type="button" class="dgate_btn dgate_link" data-go="skip">Not now</button>`);

    const addBtn = root.querySelector('[data-go="add"]');
    const togglePwBtn = root.querySelector('[data-go="toggle-pw"]');
    const pwPanel = root.querySelector('#dgate_setup_pw');
    const pwForm = root.querySelector('[data-setup-pw-form]');
    const newPwEl = root.querySelector('#dgate_new_pw');
    const confirmPwEl = root.querySelector('#dgate_confirm_pw');
    const savePwBtn = root.querySelector('[data-go="save-pw"]');
    const msg = root.querySelector('#dgate_setup_msg');
    const skipWarn = root.querySelector('#dgate_skip_warn');
    const enterBtn = root.querySelector('[data-go="enter"]');
    const skipBtn = root.querySelector('[data-go="skip"]');

    const messenger = createFieldMessenger(msg, () => [newPwEl, confirmPwEl]);
    const revealEnter = () => {
        skipWarn.hidden = true;
        enterBtn.hidden = false;
        skipBtn.hidden = true;
    };

    addBtn?.addEventListener('click', async () => {
        addBtn.disabled = true;
        messenger.clear();
        try {
            await addFaceId({ accountHandle: handle });
            enrolledPasskey = true;
            messenger.ok(`${AUTH_LABEL} is on.`);
            addBtn.textContent = `Add another ${AUTH_LABEL}`;
            revealEnter();
            enterBtn.focus();
        } catch (error) {
            messenger.error(friendlyError(error, true));
        } finally {
            addBtn.disabled = false;
        }
    });

    togglePwBtn?.addEventListener('click', () => {
        const opening = pwPanel.hidden;
        pwPanel.hidden = !opening;
        togglePwBtn.setAttribute('aria-expanded', String(opening));
        if (opening) newPwEl?.focus();
    });

    pwForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const pw = String(newPwEl?.value || '');
        const confirmPw = String(confirmPwEl?.value || '');
        const check = validateNewPasswordPair(pw, confirmPw, minLen);
        if (!check.ok) {
            const badEl = check.field === 'new' ? newPwEl : confirmPwEl;
            messenger.error(check.error, [badEl]);
            badEl?.focus();
            return;
        }
        savePwBtn.disabled = true;
        messenger.clear();
        try {
            await post('/password/set', { newPassword: pw }, { accountHandle: handle });
            configuredPassword = true;
            pwForm.remove();
            pwPanel.hidden = true;
            togglePwBtn?.remove();
            messenger.ok('Password saved.');
            revealEnter();
            enterBtn.focus();
        } catch (error) {
            messenger.error(friendlyError(error), [newPwEl]);
            savePwBtn.disabled = false;
        }
    });

    enterBtn.addEventListener('click', finish);
    root.querySelector('[data-go="skip-confirm"]')?.addEventListener('click', finish);
    skipBtn.addEventListener('click', () => {
        if (enrolledPasskey || configuredPassword) {
            finish();
            return;
        }
        skipWarn.hidden = false;
        root.querySelector('[data-go="skip-confirm"]')?.focus();
    });
    return root;
}
