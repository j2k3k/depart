/**
 * Depart Gate Account Security Settings Screen (lazily loaded ONLY on `/__gate/settings`).
 */
import {
    RECONNECT_URL,
    clearSavedAccount,
    purgeAccountStorage,
    broadcastAccountChanged,
    watchAccountSwitch,
    signOutGateSession,
} from '../../../../shared/lib/account-session.js';
import {
    API,
    AUTH_LABEL,
    faceIdSupported,
    post,
    unlockWithFaceId,
    addFaceId,
    signalRemovedPasskey,
    friendlyError,
} from '../rpc.js';
import {
    LOGO_SVG,
    esc,
    when,
    minutesText,
    mount,
    passwordFieldHtml,
    newPasswordFieldsHtml,
    validateNewPasswordPair,
    createFieldMessenger,
    wirePasswordToggles,
} from '../dom.js';

export function settingsScreen(data) {
    const minLen = Math.max(4, Math.min(128, Number(data.passwordMinLength) || 12));
    let hasPassword = Boolean(data.hasPassword);
    let isFresh = Boolean(data.fresh);
    let freshNoCurrent = Boolean(data.freshForPasswordWithoutCurrent);
    const passkeys = Array.isArray(data.passkeys) ? data.passkeys : [];
    const canRemovePasskey = passkeys.length > 1 || hasPassword;

    const items = passkeys.map(p => {
        const hostNote = p.rpId
            ? (data.currentHost && p.rpId !== data.currentHost ? ` · ${p.rpId} (other address)` : ` · ${p.rpId}`)
            : '';
        return `
            <li>
                <span class="dgate_meta">${esc(p.label)}<small>Added ${esc(when(p.created))} · last used ${esc(when(p.lastUsed))}${esc(hostNote)}</small></span>
                <button type="button" class="dgate_btn dgate_secondary" data-remove="${esc(p.id)}" ${canRemovePasskey ? '' : 'disabled title="Set a password or add another passkey first"'}>Remove</button>
            </li>`;
    }).join('');

    const curPwField = () => passwordFieldHtml({
        id: 'dgate_cur_pw',
        name: 'currentPassword',
        label: 'Current password',
        autocomplete: 'current-password',
        toggleLabel: 'Show current password',
    });

    const root = mount(`
        ${LOGO_SVG}
        <h1>Sign-in &amp; security</h1>
        <div class="dgate_badge">Signed in as <strong>${esc(data.username || 'admin')}</strong> (${esc(data.role || 'member')})</div>
        <div class="dgate_field">
            <label for="dgate_idle">Ask to sign in again after</label>
            <select id="dgate_idle">${(data.choices || [5, 10, 20, 60, 240, 720]).map(m => `<option value="${m}" ${m === data.idleMinutes ? 'selected' : ''}>${esc(minutesText(m))} without use</option>`).join('')}</select>
        </div>
        ${items ? `<ul class="dgate_list">${items}</ul>` : `<p>${esc(AUTH_LABEL)} isn't set up on this account yet.</p>`}
        ${(!canRemovePasskey && passkeys.length === 1) ? '<p class="dgate_hint">Set a password or add another passkey before removing your only passkey.</p>' : ''}
        ${faceIdSupported() ? `<button type="button" class="dgate_btn dgate_secondary" data-go="add">Add ${esc(AUTH_LABEL)} on this device</button>` : ''}
        <div class="dgate_rule"></div>
        <button type="button" class="dgate_btn dgate_secondary" data-go="toggle-pw" aria-expanded="false" aria-controls="dgate_pw_box">${hasPassword ? 'Change password' : 'Set a password'}</button>
        <div id="dgate_pw_box" class="dgate_panel" hidden>
            <form method="post" action="/__gate/password/set" data-settings-pw-form novalidate>
                <input type="text" name="username" autocomplete="username" value="${esc(data.username || '')}" readonly class="dgate_sr" tabindex="-1" aria-hidden="true">
                ${(hasPassword && !freshNoCurrent) ? curPwField() : ''}
                ${newPasswordFieldsHtml({
                    newId: 'dgate_set_pw',
                    confirmId: 'dgate_set_pw2',
                    minLen,
                    hint: `At least ${minLen} characters. Changing your password signs out your other devices.`,
                    newToggleLabel: 'Show new password',
                    confirmLabel: 'Confirm new password',
                })}
                <button type="submit" class="dgate_btn dgate_primary" data-go="save-pw">${hasPassword ? 'Update password' : 'Save password'}</button>
            </form>
        </div>
        ${hasPassword ? `
            <button type="button" class="dgate_btn dgate_secondary" data-go="remove-pw" ${passkeys.length === 0 ? 'disabled' : ''}>Remove password</button>
            ${passkeys.length === 0 ? `<p class="dgate_hint">Add ${AUTH_LABEL === 'Face ID' ? 'Face ID' : 'a passkey'} before removing your password.</p>` : ''}` : ''}
        <div id="dgate_settings_msg" class="dgate_msg" role="alert" aria-live="assertive"></div>
        <div class="dgate_rule"></div>
        <button type="button" class="dgate_btn dgate_secondary" data-go="signout">Sign out</button>
        <button type="button" class="dgate_btn dgate_primary" data-go="back">Back to the story</button>`);

    const accountHandle = String(data.handle || '');
    const stopWatch = watchAccountSwitch({
        getExpectedHandle: () => accountHandle,
        onChanged: () => location.replace(RECONNECT_URL),
    });
    const msg = root.querySelector('#dgate_settings_msg');
    const messenger = createFieldMessenger(msg, () => [
        root.querySelector('#dgate_cur_pw'),
        root.querySelector('#dgate_set_pw'),
        root.querySelector('#dgate_set_pw2'),
    ]);

    const pwForm = root.querySelector('[data-settings-pw-form]');
    const ensureCurrentPasswordField = () => {
        let curEl = root.querySelector('#dgate_cur_pw');
        if (curEl || !pwForm) return curEl;
        const tmp = document.createElement('div');
        tmp.innerHTML = curPwField();
        const wrap = tmp.firstElementChild;
        if (!wrap) return null;
        const firstField = pwForm.querySelector('.dgate_field');
        pwForm.insertBefore(wrap, firstField || pwForm.firstChild);
        wirePasswordToggles(wrap);
        return wrap.querySelector('#dgate_cur_pw');
    };

    const confirmFresh = async () => {
        if (isFresh) return true;
        if (passkeys.length > 0 && faceIdSupported()) {
            const res = await unlockWithFaceId({ conditional: false });
            if (res?.handle && accountHandle && res.handle !== accountHandle) {
                location.replace(RECONNECT_URL);
                return false;
            }
            isFresh = true;
            freshNoCurrent = true;
            return true;
        }
        throw new Error('Sign out and sign in fresh first, or enter your current password.');
    };

    root.querySelector('#dgate_idle').addEventListener('change', async (e) => {
        try {
            const r = await post('/settings', { idleMinutes: Number(e.target.value) }, { accountHandle });
            messenger.ok(`Saved: sign in again after ${minutesText(r.idleMinutes)} without use.`);
        } catch (error) {
            messenger.error(friendlyError(error));
        }
    });

    root.querySelectorAll('[data-remove]').forEach(btn => btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        if (!confirm('Remove this passkey?')) return;
        try {
            if (!(await confirmFresh())) return;
            const res = await post('/remove', { id: btn.getAttribute('data-remove') }, { accountHandle });
            signalRemovedPasskey(res.rpId, res.removedId);
            if (res.revokedCurrent) {
                stopWatch();
                purgeAccountStorage(accountHandle);
                clearSavedAccount();
                broadcastAccountChanged({ handle: '', reason: 'signout' });
                location.replace(RECONNECT_URL);
            } else {
                location.reload();
            }
        } catch (error) {
            if (error?.status === 403) isFresh = false;
            messenger.error(friendlyError(error));
        }
    }));

    const addBtn = root.querySelector('[data-go="add"]');
    addBtn?.addEventListener('click', async () => {
        addBtn.disabled = true;
        try {
            if (!(await confirmFresh())) { addBtn.disabled = false; return; }
            await addFaceId({ accountHandle });
            location.replace(`${API}/settings`);
        } catch (error) {
            if (error?.status === 403) isFresh = false;
            messenger.error(friendlyError(error, true));
            addBtn.disabled = false;
        }
    });

    const togglePwBtn = root.querySelector('[data-go="toggle-pw"]');
    const pwBox = root.querySelector('#dgate_pw_box');
    togglePwBtn?.addEventListener('click', () => {
        const opening = pwBox.hidden;
        pwBox.hidden = !opening;
        togglePwBtn.setAttribute('aria-expanded', String(opening));
        if (opening) (root.querySelector('#dgate_cur_pw') || root.querySelector('#dgate_set_pw'))?.focus();
    });

    pwForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const curEl = root.querySelector('#dgate_cur_pw');
        const newEl = root.querySelector('#dgate_set_pw');
        const confEl = root.querySelector('#dgate_set_pw2');
        const saveBtn = root.querySelector('[data-go="save-pw"]');
        const currentPassword = String(curEl?.value || '');
        const newPassword = String(newEl?.value || '');
        const confirmPassword = String(confEl?.value || '');
        if (curEl && !currentPassword) {
            messenger.error('Enter your current password.', [curEl]);
            curEl.focus();
            return;
        }
        const check = validateNewPasswordPair(newPassword, confirmPassword, minLen, { mismatchMessage: 'New passwords do not match.' });
        if (!check.ok) {
            const badEl = check.field === 'new' ? newEl : confEl;
            messenger.error(check.error, [badEl]);
            badEl?.focus();
            return;
        }
        saveBtn.disabled = true;
        messenger.clear();
        try {
            if (!hasPassword && !(await confirmFresh())) {
                saveBtn.disabled = false;
                return;
            }
            if (hasPassword && !curEl && !freshNoCurrent) {
                if (passkeys.length > 0 && faceIdSupported()) {
                    if (!(await confirmFresh())) { saveBtn.disabled = false; return; }
                } else {
                    const revealed = ensureCurrentPasswordField();
                    messenger.error('Enter your current password to continue.', [revealed]);
                    revealed?.focus();
                    saveBtn.disabled = false;
                    return;
                }
            }
            await post('/password/set', { currentPassword, newPassword }, { accountHandle });
            hasPassword = true;
            isFresh = true;
            pwForm.remove();
            messenger.ok('Password saved. Other sessions on this account were signed out.');
            setTimeout(() => location.replace(`${API}/settings`), 700);
        } catch (error) {
            let revealed = null;
            if (error?.data?.needFresh) {
                isFresh = false;
                freshNoCurrent = false;
                if (hasPassword) {
                    revealed = ensureCurrentPasswordField();
                    revealed?.focus();
                }
            }
            const badFields = revealed ? [revealed] : (curEl ? [curEl, newEl] : [newEl]);
            messenger.error(friendlyError(error), badFields);
            saveBtn.disabled = false;
        }
    });

    root.querySelector('[data-go="remove-pw"]')?.addEventListener('click', async () => {
        if (!confirm('Remove your password? You will sign in using your passkey.')) return;
        try {
            if (!(await confirmFresh())) return;
            await post('/password/remove', {}, { accountHandle });
            location.replace(`${API}/settings`);
        } catch (error) {
            if (error?.data?.needFresh) isFresh = false;
            messenger.error(friendlyError(error));
        }
    });

    const signoutBtn = root.querySelector('[data-go="signout"]');
    signoutBtn.addEventListener('click', async () => {
        signoutBtn.disabled = true;
        messenger.clear();
        const res = await signOutGateSession({ accountHandle, timeoutMs: 8000 });
        if (!res.ok) {
            messenger.error('Could not reach the host to sign out. Check your connection and tap Sign out again.');
            signoutBtn.disabled = false;
            return;
        }
        stopWatch();
        location.replace(RECONNECT_URL);
    });

    root.querySelector('[data-go="back"]').addEventListener('click', () => {
        stopWatch();
        location.replace(RECONNECT_URL);
    });

    if (data.add && data.fresh) {
        messenger.ok(`Signed in. Tap "Add ${AUTH_LABEL} on this device" to finish.`);
    }
    return root;
}
