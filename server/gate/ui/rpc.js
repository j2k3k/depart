/**
 * Depart Gate UI RPC & WebAuthn helpers.
 */
import {
    ACCOUNT_HEADER,
    RECONNECT_URL,
    readSavedAccount,
    writeSavedAccount,
    broadcastAccountChanged,
} from '../../../shared/lib/account-session.js';

export const API = '/__gate';
export const AUTH_LABEL = /iPhone|iPad|iPod/i.test(globalThis.navigator?.userAgent || '')
    ? 'Face ID'
    : 'Passkey';

const AUTHENTICATED_POST_PATHS = new Set([
    '/touch',
    '/lock',
    '/password/set',
    '/password/remove',
    '/register/options',
    '/register/verify',
    '/settings',
    '/remove',
]);

const enc = (buffer) => {
    let s = '';
    for (const b of new Uint8Array(buffer)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const dec = (str) => {
    const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, c => c.charCodeAt(0));
};

function syncCurrentPasskeyUser(info) {
    try {
        if (!info?.userId || !info?.username) return;
        if (typeof PublicKeyCredential?.signalCurrentUserDetails !== 'function') return;
        PublicKeyCredential.signalCurrentUserDetails({
            rpId: location.hostname,
            userId: info.userId,
            name: info.username,
            displayName: info.username,
        }).catch(() => {});
    } catch { /* unsupported browser */ }
}

export function signalRemovedPasskey(rpId, credentialId) {
    try {
        if (!credentialId || typeof PublicKeyCredential?.signalUnknownCredential !== 'function') return;
        PublicKeyCredential.signalUnknownCredential({
            rpId: rpId || location.hostname,
            credentialId,
        }).catch(() => {});
    } catch { /* unsupported browser */ }
}

export function faceIdSupported() {
    return !!(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
}

export function friendlyError(error, creating = false) {
    const name = error?.name;
    if (name === 'TypeError' || /failed to fetch|load failed|networkerror/i.test(String(error?.message || ''))) {
        return 'Can\'t reach the host right now. It may be asleep, shut down, or Tailscale may be off.';
    }
    if (name === 'NotAllowedError' || name === 'AbortError') return `${AUTH_LABEL} was cancelled or timed out. Tap to try again.`;
    if (name === 'InvalidStateError' && creating) return `This device already has ${AUTH_LABEL} set up for this account.`;
    if (name === 'SecurityError') return `${AUTH_LABEL} can't be used at this address.`;
    if (name === 'NotSupportedError') return `This browser can't use ${AUTH_LABEL} here. Use your password or a sign-in link instead.`;
    return error?.message || 'Something went wrong.';
}

export async function post(path, body = {}, { signal = null, accountHandle = '', timeoutMs = 0 } = {}) {
    const ctl = timeoutMs > 0 ? new AbortController() : null;
    let timer = null;
    const onOuterAbort = () => { try { ctl?.abort(signal?.reason); } catch { /* ignore */ } };
    if (ctl) {
        timer = setTimeout(() => { try { ctl.abort(new DOMException('Timeout', 'TimeoutError')); } catch { /* ignore */ } }, timeoutMs);
        if (signal?.aborted) onOuterAbort();
        else signal?.addEventListener?.('abort', onOuterAbort, { once: true });
    }
    const effSignal = ctl ? ctl.signal : (signal || undefined);
    const handle = String(accountHandle || (AUTHENTICATED_POST_PATHS.has(path) ? readSavedAccount()?.handle : '') || '').trim();
    const headers = {
        'Content-Type': 'application/json',
        ...(handle ? { [ACCOUNT_HEADER]: handle } : {}),
    };
    try {
        const response = await fetch(API + path, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            cache: 'no-store',
            credentials: 'same-origin',
            ...(effSignal ? { signal: effSignal } : {}),
        });
        const data = await response.json().catch(() => ({}));
        if (response.status === 409 && data?.code === 'account-changed') {
            location.replace(RECONNECT_URL);
            throw Object.assign(new Error('Account changed'), { status: 409, code: 'account-changed', data });
        }
        if (!response.ok) {
            throw Object.assign(new Error(data.error || `Error ${response.status}`), {
                status: response.status,
                data,
            });
        }
        return data;
    } finally {
        if (timer) clearTimeout(timer);
        if (ctl) signal?.removeEventListener?.('abort', onOuterAbort);
    }
}

/** Passkey / Face ID -> a fresh session. Supports modal or conditional autofill mediation. */
export async function unlockWithFaceId({ signal = null, conditional = false } = {}) {
    const o = await post('/auth/options', conditional ? { conditional: true } : {}, { signal });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const credential = await navigator.credentials.get({
        ...(signal ? { signal } : {}),
        ...(conditional ? { mediation: 'conditional' } : {}),
        publicKey: {
            challenge: dec(o.challenge),
            rpId: o.rpId,
            allowCredentials: (o.allowCredentials || []).map(c => ({
                type: 'public-key',
                id: dec(c.id),
                ...(c.transports?.length ? { transports: c.transports } : {}),
            })),
            userVerification: 'required',
            timeout: o.timeout,
        },
    });
    if (!credential || signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const r = credential.response;
    const res = await post('/auth/verify', {
        id: credential.id,
        clientDataJSON: enc(r.clientDataJSON),
        authenticatorData: enc(r.authenticatorData),
        signature: enc(r.signature),
        userHandle: r.userHandle ? enc(r.userHandle) : '',
    }, { signal });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    writeSavedAccount(res);
    broadcastAccountChanged({ handle: res.handle || '', reason: 'passkey' });
    syncCurrentPasskeyUser(res);
    return res;
}

/** Enroll a new passkey on this device (requires a fresh session). */
export async function addFaceId({ accountHandle = '' } = {}) {
    const o = await post('/register/options', {}, { accountHandle });
    const credential = await navigator.credentials.create({
        publicKey: {
            challenge: dec(o.challenge),
            rp: o.rp,
            user: { ...o.user, id: dec(o.user.id) },
            pubKeyCredParams: o.pubKeyCredParams,
            excludeCredentials: (o.excludeCredentials || []).map(c => ({ type: 'public-key', id: dec(c.id) })),
            authenticatorSelection: o.authenticatorSelection,
            ...(o.extensions ? { extensions: o.extensions } : {}),
            attestation: 'none',
            timeout: o.timeout,
        },
    });
    const r = credential.response;
    const res = await post('/register/verify', {
        id: credential.id,
        clientDataJSON: enc(r.clientDataJSON),
        attestationObject: enc(r.attestationObject),
        transports: typeof r.getTransports === 'function' ? r.getTransports() : [],
    }, { accountHandle });
    writeSavedAccount(res);
    syncCurrentPasskeyUser(res);
    return res;
}
