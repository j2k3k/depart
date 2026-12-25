/**
 * Depart Gate: `/__gate/*` GET asset/page routes and authenticated/auth POST endpoints.
 */
import { CLIENT_ACCOUNT_HEADER, validateSameOrigin } from '../security/boundary.mjs';
import { getGateAsset } from './assets.mjs';
import { IDLE_CHOICES } from './store.mjs';
import { revokePairingCode, verifyAndConsumePairingCode } from './pairing.mjs';
import {
    ScryptBusyError,
    hashPassword,
    isValidPasswordInput,
    normalizeUsername,
    validatePassword,
    verifyPassword,
    verifyPasswordDummy,
} from './password.mjs';
import { verifyAssertion, verifyRegistration } from './webauthn.mjs';
import {
    clearCookieHeader,
    deviceLabel,
    locked,
    readJson,
    send,
    sendPage,
    sha256hex,
} from './http-utils.mjs';

const MAX_MODAL_ALLOW_CREDS = 64;
const MAX_CREDENTIALS_PER_ACCOUNT = 16;
const PW_SET_SESSION_FAIL_LIMIT = 5;

function rateLimited(res, retrySec, message = 'Too many tries. Wait a minute.') {
    return send(res, 429, { error: message, retryAfter: retrySec }, { 'Retry-After': String(Math.max(1, retrySec)) });
}

export function createGateRouteHandler({
    store,
    sessions,
    streams,
    throttle,
    challenges,
    statePath,
    getPasswordMinLength,
    now = Date.now,
    log = () => {},
}) {
    function redirect(res, loc) {
        res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
        return res.end();
    }

    function accountViewBase(account) {
        return {
            idleMinutes: account.idleMinutes,
            hasPassword: Boolean(account.passwordHash),
            passwordMinLength: getPasswordMinLength(),
            username: account.username,
            handle: account.handle,
            role: account.role,
        };
    }

    function sendPasswordThrottled(res, pwCheck, extraHint = '') {
        const retryMin = Math.max(1, Math.ceil(pwCheck.retrySec / 60));
        const suffix = extraHint ? `, ${extraHint}` : '.';
        return send(res, 429, {
            error: `Too many attempts. Try again in ${retryMin} min${suffix}`,
            retryAfter: pwCheck.retrySec,
            retryMinutes: retryMin,
        }, { 'Retry-After': String(pwCheck.retrySec) });
    }

    async function withScryptGuard(res, fn) {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof ScryptBusyError) {
                return rateLimited(res, err.retryAfter || 1, err.message);
            }
            throw err;
        }
    }

    function verifyPasswordSetIntact(accountId, snapHash, snapEpoch, snapSessionHash) {
        const liveAccount = store.findAccountById(accountId);
        const liveSession = store.sessions.find(s => s.hash === snapSessionHash && store.sessionAlive(s));
        if (!liveAccount || !liveSession || liveAccount.passwordHash !== snapHash || sessions.getAuthEpoch(accountId) !== snapEpoch) {
            return null;
        }
        return { liveAccount, liveSession };
    }

    function handleGet(req, res, url, route, rpId, login, session, account) {
        const asset = getGateAsset(route);
        if (asset) {
            return send(res, 200, asset.text, asset.headers);
        }
        if (route === '/status') {
            return send(res, 200, sessions.statusFor(req, login, rpId));
        }
        if (route === '/pair') {
            // Always render the pair screen (never redirect to another signed-in user's /__gate/setup,
            // because invite URLs carry the code in the fragment `#CODE` which is invisible to the server).
            return sendPage(res, {
                view: 'pair',
                host: rpId,
                password: sessions.hasAnyPassword(),
                hasPasskeys: sessions.allHostCredentials(rpId).length > 0,
            });
        }
        if (route === '/password') {
            if (session && account) return redirect(res, '/');
            return sendPage(res, sessions.unlockData(rpId, { expandPassword: true }));
        }
        if (route === '/' || route === '' || route === '/unlock') {
            if (session && account) return redirect(res, '/');
            return sendPage(res, sessions.unlockData(rpId));
        }
        if (route === '/setup') {
            if (!session || !account) return sendPage(res, sessions.unlockData(rpId));
            if (!sessions.freshForSetup(session)) return redirect(res, '/__gate/settings');
            sessions.touch(session);
            return sendPage(res, {
                view: 'setup',
                ...accountViewBase(account),
                passkeys: account.credentials.length,
                host: rpId,
            });
        }
        if (route === '/settings') {
            if (!session || !account) return sendPage(res, sessions.unlockData(rpId));
            sessions.touch(session);
            return sendPage(res, {
                view: 'settings',
                ...accountViewBase(account),
                choices: IDLE_CHOICES,
                fresh: sessions.freshForSetup(session),
                freshForPasswordWithoutCurrent: sessions.freshForPairOrPasskey(session),
                currentHost: rpId,
                add: url.searchParams.get('add') === '1',
                passkeys: account.credentials.map(c => ({
                    id: c.id, label: c.label, rpId: c.rpId || null, created: c.created, lastUsed: c.lastUsed,
                })),
            });
        }
        return send(res, 404, { error: 'not found' });
    }

    async function handlePasswordVerify(res, body, actorKey, login, session) {
        const rawUser = typeof body?.username === 'string' ? body.username : '';
        const rawPass = typeof body?.password === 'string' ? body.password : '';
        const normUser = normalizeUsername(rawUser);
        // Reject empty / >256 / NUL password shapes BEFORE account lookup (prevents timing oracle & scrypt burn).
        if (!normUser || !isValidPasswordInput(rawPass)) {
            return send(res, 400, { error: 'Enter a valid username and password.' });
        }
        const pwCheck = throttle.checkPassword(normUser, actorKey);
        if (pwCheck.throttled) {
            return sendPasswordThrottled(res, pwCheck, 'or use a passkey or a sign-in link from the host.');
        }
        const target = store.findAccountByUsername(normUser);
        return withScryptGuard(res, async () => {
            if (!target || !target.passwordHash) {
                await verifyPasswordDummy(rawPass);
                throttle.recordPasswordFailure(normUser, actorKey);
                log('Password sign-in refused (unknown account or password not set)');
                return send(res, 403, { error: "That username and password don't match." });
            }
            const snapHash = target.passwordHash;
            const snapEpoch = sessions.getAuthEpoch(target.id);
            const check = await verifyPassword(rawPass, snapHash);
            // Re-verify post-await state so a concurrent password reset/lock/revoke/removal invalidates in-flight logins.
            const liveTarget = store.findAccountById(target.id);
            const stateIntact = Boolean(liveTarget && liveTarget.passwordHash === snapHash && sessions.getAuthEpoch(target.id) === snapEpoch);
            const tsOk = stateIntact && sessions.tailscalePinMatches(liveTarget, login);
            if (!check.ok || !tsOk) {
                throttle.recordPasswordFailure(normUser, actorKey);
                log(`Password sign-in refused for ${target.username}${check.ok && stateIntact && !tsOk ? ' (Tailscale account mismatch)' : ''}`);
                return send(res, 403, { error: "That username and password don't match." });
            }
            if (check.needsRehash) {
                try {
                    const rehashed = await hashPassword(rawPass, { minLength: 4 });
                    const stillLive = store.findAccountById(target.id);
                    if (stillLive && stillLive.passwordHash === snapHash && sessions.getAuthEpoch(target.id) === snapEpoch) {
                        stillLive.passwordHash = rehashed;
                    }
                } catch { /* non-fatal */ }
            }
            const finalTarget = store.findAccountById(target.id);
            if (!finalTarget || sessions.getAuthEpoch(target.id) !== snapEpoch) {
                return send(res, 403, { error: "That username and password don't match." });
            }
            sessions.pinTailscaleIfUnset(finalTarget, login);
            throttle.clearPassword(finalTarget.username);
            sessions.startSession(res, 'password', session, finalTarget);
            log(`Signed in with password (${finalTarget.username})`);
            return send(res, 200, {
                ok: true,
                next: '/',
                username: finalTarget.username,
                handle: finalTarget.handle,
                role: finalTarget.role,
            });
        });
    }

    async function handlePasswordSet(res, body, actorKey, session, account) {
        const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
        const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
        // Validate newPassword BEFORE running scrypt on currentPassword (prevents unthrottled pure oracle).
        const newVal = validatePassword(newPassword, {
            minLength: getPasswordMinLength(),
            username: account.username,
        });
        if (!newVal.ok) {
            return send(res, 400, { error: newVal.error });
        }
        const snapHash = account.passwordHash;
        const snapEpoch = sessions.getAuthEpoch(account.id);
        const snapSessionHash = session.hash;
        return withScryptGuard(res, async () => {
            if (account.passwordHash) {
                if (currentPassword) {
                    const pwCheck = throttle.checkPassword(account.username, actorKey);
                    if (pwCheck.throttled) {
                        return sendPasswordThrottled(res, pwCheck);
                    }
                    const check = await verifyPassword(currentPassword, snapHash);
                    const intact = verifyPasswordSetIntact(account.id, snapHash, snapEpoch, snapSessionHash);
                    if (!intact) return locked(res);
                    const { liveSession: liveSess } = intact;
                    if (!check.ok) {
                        throttle.recordPasswordFailure(account.username, actorKey);
                        liveSess.pwSetFails = (liveSess.pwSetFails || 0) + 1;
                        if (liveSess.pwSetFails >= PW_SET_SESSION_FAIL_LIMIT) {
                            sessions.revokeSingleSession(liveSess.hash);
                            return send(res, 403, { error: 'Too many wrong current password tries. Sign in again.' }, {
                                'Set-Cookie': clearCookieHeader(),
                            });
                        }
                        return send(res, 403, { error: 'Current password did not match.' });
                    }
                    liveSess.pwSetFails = 0;
                } else if (!sessions.freshForPairOrPasskey(session)) {
                    return send(res, 403, { error: 'Enter your current password or sign in fresh with a passkey first.', needFresh: true });
                }
            } else if (!sessions.freshForSetup(session)) {
                return send(res, 403, { error: 'Sign in fresh with a passkey or a sign-in link first.', needFresh: true });
            }
            let hashed;
            try {
                hashed = await hashPassword(newPassword, {
                    minLength: getPasswordMinLength(),
                    username: account.username,
                });
            } catch (valErr) {
                if (valErr instanceof ScryptBusyError) throw valErr;
                return send(res, 400, { error: valErr.message });
            }
            const intact = verifyPasswordSetIntact(account.id, snapHash, snapEpoch, snapSessionHash);
            if (!intact) return locked(res);
            const { liveAccount, liveSession: liveSess } = intact;
            liveAccount.passwordHash = hashed;
            liveAccount.lastLoginAt = now();
            sessions.bumpAuthEpoch(liveAccount.id);
            store.saveStateNow();
            throttle.clearPassword(liveAccount.username);
            revokePairingCode({ statePath, accountId: liveAccount.id });
            sessions.revokeAccountSessions(liveAccount.id, { exceptHash: liveSess.hash });
            sessions.startSession(res, 'password', liveSess, liveAccount, { saveState: false });
            log(`Password updated for ${liveAccount.username}`);
            return send(res, 200, {
                ok: true,
                hasPassword: true,
                username: liveAccount.username,
                handle: liveAccount.handle,
                role: liveAccount.role,
            });
        });
    }

    function handlePairVerify(req, res, body, actorKey, login, session) {
        const lim = throttle.checkBuckets([[`pair:${actorKey}`, 5], ['pair:global', 100]]);
        if (lim.limited) return rateLimited(res, lim.retrySec);
        let resolvedTarget = null;
        const pairResult = verifyAndConsumePairingCode({
            statePath,
            code: body?.code,
            now,
            canRedeem: ({ accountId, kind }) => {
                const cand = store.findAccountById(accountId);
                if (!cand) return { ok: false, reason: 'missing_account', error: 'That account no longer exists.' };
                if (kind === 'invite' && (cand.passwordHash || cand.credentials.length > 0)) {
                    return { ok: false, reason: 'already_configured', error: 'That invite link is no longer valid because the account is already set up.' };
                }
                if (!sessions.tailscalePinMatches(cand, login)) {
                    return { ok: false, reason: 'tailscale_mismatch', error: "This Tailscale account can't open Depart." };
                }
                resolvedTarget = cand;
                return { ok: true };
            },
        });
        if (!pairResult.ok) {
            if (pairResult.reason === 'already_configured' && pairResult.accountId) {
                revokePairingCode({ statePath, accountId: pairResult.accountId });
            }
            throttle.hitBuckets([`pair:${actorKey}`, 'pair:global']);
            log(`Host pairing code refused (${pairResult.reason})`);
            const msg = pairResult.error || (
                pairResult.reason === 'expired' || pairResult.reason === 'none'
                    ? 'No active sign-in link on the host (or it expired). Ask the host for a new link.'
                    : "That pairing code didn't match."
            );
            return send(res, 403, { error: msg, reason: pairResult.reason });
        }
        const target = resolvedTarget;
        sessions.pinTailscaleIfUnset(target, login);
        throttle.clearPassword(target.username);
        sessions.startSession(res, 'pair', session, target);
        log(`Paired device for ${target.username} (${deviceLabel(req.headers['user-agent'])})`);
        return send(res, 200, {
            ok: true,
            next: '/__gate/setup',
            ...accountViewBase(target),
            hasPasskey: target.credentials.length > 0,
        });
    }

    return async function gateRoute(req, res, url, rpId, hostHeader, login) {
        const route = url.pathname.slice('/__gate'.length);
        const { session, account } = sessions.currentSessionAndAccount(req, login);
        const origin = `https://${hostHeader}`;

        if (req.method === 'GET') {
            return handleGet(req, res, url, route, rpId, login, session, account);
        }
        if (req.method !== 'POST') return send(res, 405, { error: 'method' });

        const originCheck = validateSameOrigin({
            method: req.method,
            headers: req.headers,
            host: hostHeader,
            allowedHosts: [rpId],
            requireOrigin: true,
            requireHttps: true,
        });
        if (!originCheck.ok) return send(res, 403, { error: 'Wrong origin' });

        let body;
        try {
            body = await readJson(req);
        } catch {
            return send(res, 400, { error: 'Bad request' });
        }

        const actorKey = throttle.actorKey(login);
        const claimedAccount = String(req.headers[CLIENT_ACCOUNT_HEADER] || '').trim();
        const isBrowserSameOrigin = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase() === 'same-origin';
        const checkAccountClaim = ({ allowMissing = false } = {}) => {
            if (!account) return true;
            if ((claimedAccount && claimedAccount !== account.handle) || (!allowMissing && isBrowserSameOrigin && !claimedAccount)) {
                send(res, 409, { error: 'Account changed', code: 'account-changed' });
                return false;
            }
            return true;
        };
        const requireAuth = ({ fresh = false, freshMsg = '', allowMissingClaim = false } = {}) => {
            if (!session || !account) {
                locked(res);
                return false;
            }
            if (!checkAccountClaim({ allowMissing: allowMissingClaim })) return false;
            if (fresh && !sessions.freshForSetup(session)) {
                send(res, 403, { error: freshMsg, needFresh: true });
                return false;
            }
            return true;
        };
        const requireRegisterReady = (res, bucketPrefix) => {
            if (!session || !account || !sessions.freshForSetup(session)) {
                send(res, 403, { error: 'Sign in fresh with a passkey, your password, or a sign-in link first.' });
                return false;
            }
            if (!checkAccountClaim()) return false;
            if (account.credentials.length >= MAX_CREDENTIALS_PER_ACCOUNT) {
                send(res, 400, { error: `You already have the maximum of ${MAX_CREDENTIALS_PER_ACCOUNT} passkeys on this account.` });
                return false;
            }
            const lim = throttle.checkBuckets([[`${bucketPrefix}:${account.id}`, 10]]);
            if (lim.limited) {
                rateLimited(res, lim.retrySec, 'Too many passkey setup requests. Wait a minute.');
                return false;
            }
            return true;
        };

        switch (route) {
            case '/touch':
                if (!requireAuth()) return;
                sessions.touch(session);
                return send(res, 200, { ok: true, idleMinutes: account.idleMinutes });

            case '/lock':
                if (session && account) {
                    if (!requireAuth({ allowMissingClaim: true })) return;
                    sessions.bumpAuthEpoch(account.id);
                    sessions.revokeAccountSessions(account.id);
                }
                return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader() });

            case '/password/verify':
                return handlePasswordVerify(res, body, actorKey, login, session);

            case '/password/set':
                if (!requireAuth()) return;
                return handlePasswordSet(res, body, actorKey, session, account);

            case '/password/remove':
                if (!requireAuth({ fresh: true, freshMsg: 'Sign in fresh before removing your password.' })) return;
                if (!account.credentials.length) {
                    return send(res, 400, { error: 'Set up a passkey before removing your password.' });
                }
                account.passwordHash = null;
                sessions.bumpAuthEpoch(account.id);
                store.saveStateNow();
                sessions.revokeAccountSessions(account.id, { exceptHash: session.hash });
                sessions.touch(session);
                log(`Password removed for ${account.username}`);
                return send(res, 200, { ok: true, hasPassword: false });

            case '/pair/verify':
                return handlePairVerify(req, res, body, actorKey, login, session);

            case '/auth/options': {
                const allowed = sessions.allHostCredentials(rpId);
                if (!allowed.length) {
                    return send(res, 409, {
                        code: 'pair-needed',
                        wrongHost: sessions.hasAnyPasskey(),
                        error: sessions.hasAnyPasskey()
                            ? `Your saved passkeys belong to another address, not ${rpId}. Pair this address with a link from the host.`
                            : 'No passkey is set up yet.',
                    });
                }
                const conditional = body?.conditional === true;
                const lim = throttle.checkBuckets([[`auth_opt:${actorKey}`, 30], ['auth_opt:global', 300]]);
                if (lim.limited) return rateLimited(res, lim.retrySec);
                // Don't charge browser conditional autofill against the caller's interactive bucket.
                throttle.hitBuckets(conditional ? ['auth_opt:global'] : [`auth_opt:${actorKey}`, 'auth_opt:global']);
                const allowCredentials = (conditional || allowed.length > MAX_MODAL_ALLOW_CREDS)
                    ? []
                    : allowed.map(c => ({ id: c.id, transports: c.transports || [] }));
                return send(res, 200, {
                    challenge: challenges.issue('auth'),
                    rpId,
                    timeout: 60000,
                    allowCredentials,
                });
            }

            case '/auth/verify': {
                const credKey = typeof body?.id === 'string' && body.id.length <= 1500
                    ? `auth:cred:${sha256hex(body.id).slice(0, 16)}`
                    : '';
                const lim = throttle.checkBuckets([[`auth:${actorKey}`, 10], [credKey, 10], ['auth:global', 100]]);
                if (lim.limited) return rateLimited(res, lim.retrySec);
                try {
                    const {
                        account: matchedAccount,
                        credential,
                        nextSignCount,
                        verifiedAt,
                        rpId: verifiedRpId,
                    } = verifyAssertion({
                        body, host: rpId, origin, store, takeChallenge: challenges.take, now,
                    });
                    if (!sessions.tailscalePinMatches(matchedAccount, login)) {
                        const pinErr = new Error("This Tailscale account can't open Depart.");
                        pinErr.knownCred = true;
                        throw pinErr;
                    }
                    credential.signCount = nextSignCount;
                    credential.lastUsed = verifiedAt;
                    credential.rpId = verifiedRpId;
                    sessions.pinTailscaleIfUnset(matchedAccount, login);
                    throttle.clearPassword(matchedAccount.username);
                    sessions.startSession(res, 'passkey', session, matchedAccount, { credId: credential.id });
                    log(`Unlocked with Face ID (${matchedAccount.username} / ${credential.label})`);
                    return send(res, 200, {
                        ok: true,
                        next: '/',
                        username: matchedAccount.username,
                        handle: matchedAccount.handle,
                        role: matchedAccount.role,
                        userId: matchedAccount.id,
                    });
                } catch (error) {
                    const hitKeys = [`auth:${actorKey}`];
                    if (error?.knownCred) {
                        if (credKey) hitKeys.push(credKey);
                        hitKeys.push('auth:global');
                    }
                    throttle.hitBuckets(hitKeys);
                    log(`Face ID unlock refused: ${error.message}`);
                    return send(res, 403, { error: error.message });
                }
            }

            case '/register/options': {
                if (!requireRegisterReady(res, 'reg')) return;
                throttle.hitBuckets([`reg:${account.id}`]);
                return send(res, 200, {
                    challenge: challenges.issue('register', session),
                    rp: { id: rpId, name: 'Depart' },
                    user: { id: account.id, name: account.username, displayName: account.username },
                    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                    excludeCredentials: sessions.accountHostCredentials(account, rpId).map(c => ({ id: c.id })),
                    authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
                    extensions: { credProps: true },
                    timeout: 120000,
                });
            }

            case '/register/verify': {
                if (!requireRegisterReady(res, 'reg_verify')) return;
                try {
                    const credential = verifyRegistration({
                        body, host: rpId, origin, session, store, takeChallenge: challenges.take, now,
                    });
                    credential.label = deviceLabel(req.headers['user-agent']);
                    account.credentials.push(credential);
                    sessions.pinTailscaleIfUnset(account, login);
                    sessions.touch(session);
                    store.saveStateNow();
                    log(`Face ID set up for ${account.username} on ${credential.label}`);
                    return send(res, 200, {
                        ok: true,
                        label: credential.label,
                        username: account.username,
                        handle: account.handle,
                        role: account.role,
                        userId: account.id,
                    });
                } catch (error) {
                    throttle.hitBuckets([`reg_verify:${account.id}`]);
                    log(`Face ID setup refused: ${error.message}`);
                    return send(res, 400, { error: error.message });
                }
            }

            case '/settings':
                if (!requireAuth()) return;
                if (body.idleMinutes === undefined) return send(res, 400, { error: 'Nothing to change' });
                if (!IDLE_CHOICES.includes(body.idleMinutes)) return send(res, 400, { error: 'Not a choice' });
                account.idleMinutes = body.idleMinutes;
                sessions.touch(session);
                store.saveStateNow();
                streams.sweepExpired();
                return send(res, 200, { ok: true, idleMinutes: account.idleMinutes });

            case '/remove': {
                if (!requireAuth({ fresh: true, freshMsg: 'Sign in fresh before removing a passkey.' })) return;
                const targetCred = account.credentials.find(c => c.id === body?.id);
                if (!targetCred) return send(res, 404, { error: 'No such passkey' });
                if (account.credentials.length === 1 && !account.passwordHash) {
                    return send(res, 400, { error: 'Set a password or add another passkey before removing your only passkey.' });
                }
                account.credentials = account.credentials.filter(c => c.id !== targetCred.id);
                const revokedCurrent = session.credId === targetCred.id;
                sessions.revokeAccountSessions(account.id, { credId: targetCred.id });
                if (!revokedCurrent) sessions.touch(session);
                store.saveStateNow();
                const extraHeaders = revokedCurrent ? { 'Set-Cookie': clearCookieHeader() } : {};
                return send(res, 200, {
                    ok: true,
                    passkeys: account.credentials.length,
                    removedId: targetCred.id,
                    rpId: targetCred.rpId || rpId,
                    revokedCurrent,
                }, extraHeaders);
            }

            default:
                return send(res, 404, { error: 'not found' });
        }
    };
}
