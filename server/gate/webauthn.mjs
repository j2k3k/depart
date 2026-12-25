/**
 * Pure-Node WebAuthn CBOR decoding, COSE public-key conversion, authenticatorData parsing,
 * single-use challenge tracking, and registration/assertion protocol verification.
 */
import crypto from 'node:crypto';
import { randomId, safeEqual, sha256 } from './crypto-utils.mjs';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (str) => Buffer.from(String(str || ''), 'base64url');

const CHALLENGE_MS = 2 * 60000;
const MAX_CHALLENGES = 200;

export const FLAG_PRESENT = 0x01;
export const FLAG_VERIFIED = 0x04; // Face ID / Touch ID / device passcode, not just a tap

/** Decodes one CBOR item (what passkeys use for their public key) from buf at pos. */
export function cborDecode(buf, pos = 0, depth = 0) {
    if (depth > 16) throw new Error('CBOR too deep');
    if (pos >= buf.length) throw new Error('CBOR ended early');
    const first = buf[pos++];
    const major = first >> 5;
    const extra = first & 31;
    const length = () => {
        if (extra < 24) return extra;
        if (extra === 24) {
            if (pos + 1 > buf.length) throw new Error('CBOR ended early');
            const v = buf.readUInt8(pos); pos += 1; return v;
        }
        if (extra === 25) {
            if (pos + 2 > buf.length) throw new Error('CBOR ended early');
            const v = buf.readUInt16BE(pos); pos += 2; return v;
        }
        if (extra === 26) {
            if (pos + 4 > buf.length) throw new Error('CBOR ended early');
            const v = buf.readUInt32BE(pos); pos += 4; return v;
        }
        if (extra === 27) {
            if (pos + 8 > buf.length) throw new Error('CBOR ended early');
            const big = buf.readBigUInt64BE(pos);
            if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR integer overflow');
            pos += 8;
            return Number(big);
        }
        throw new Error('Unsupported CBOR length');
    };
    switch (major) {
        case 0: return { value: length(), pos };
        case 1: return { value: -1 - length(), pos };
        case 2:
        case 3: {
            const n = length();
            if (pos + n > buf.length) throw new Error('CBOR ended early');
            const bytes = buf.subarray(pos, pos + n);
            return { value: major === 2 ? Buffer.from(bytes) : bytes.toString('utf8'), pos: pos + n };
        }
        case 4: {
            const n = length();
            if (n > 1000) throw new Error('CBOR array too long');
            const items = [];
            for (let i = 0; i < n; i++) {
                const item = cborDecode(buf, pos, depth + 1);
                items.push(item.value);
                pos = item.pos;
            }
            return { value: items, pos };
        }
        case 5: {
            const n = length();
            if (n > 1000) throw new Error('CBOR map too long');
            const map = new Map();
            for (let i = 0; i < n; i++) {
                const key = cborDecode(buf, pos, depth + 1);
                const value = cborDecode(buf, key.pos, depth + 1);
                map.set(key.value, value.value);
                pos = value.pos;
            }
            return { value: map, pos };
        }
        case 6: { // a tag: skip it, keep the item
            length();
            return cborDecode(buf, pos, depth + 1);
        }
        case 7:
            if (extra === 20) return { value: false, pos };
            if (extra === 21) return { value: true, pos };
            if (extra === 22 || extra === 23) return { value: null, pos };
            throw new Error('Unsupported CBOR value');
        default:
            throw new Error('Bad CBOR');
    }
}

/** A passkey's public key (COSE) as a JWK Node can check signatures with. */
export function coseToJwk(cose) {
    if (!(cose instanceof Map)) throw new Error('Bad public key');
    const kty = cose.get(1);
    const alg = cose.get(3);
    if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
        const x = cose.get(-2), y = cose.get(-3);
        if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('Bad EC key');
        return { alg, jwk: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) } };
    }
    if (kty === 3 && alg === -257) {
        const n = cose.get(-1), e = cose.get(-2);
        if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('Bad RSA key');
        const stripZeros = (b) => {
            let i = 0;
            while (i < b.length && b[i] === 0) i++;
            return b.subarray(i);
        };
        const nTrim = stripZeros(n);
        const eTrim = stripZeros(e);
        // Require >= 2048-bit and <= 8192-bit RSA modulus and an odd exponent >= 3
        if (nTrim.length < 256 || nTrim.length > 1024) throw new Error('RSA key must be at least 2048 bits');
        if (eTrim.length < 1 || eTrim.length > 8) throw new Error('Bad RSA exponent');
        const eVal = eTrim.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
        if (eVal < 3n || (eVal & 1n) === 0n) throw new Error('Bad RSA exponent');
        return { alg, jwk: { kty: 'RSA', n: b64u(nTrim), e: b64u(eTrim) } };
    }
    throw new Error('Unsupported passkey type');
}

/** rpIdHash, flags, signCount and (when present) the new credential's id and public key. */
export function parseAuthData(authData) {
    if (!Buffer.isBuffer(authData) || authData.length < 37) throw new Error('Bad authenticator data');
    const out = {
        rpIdHash: authData.subarray(0, 32),
        flags: authData[32],
        signCount: authData.readUInt32BE(33),
    };
    if (out.flags & 0x40) {
        if (authData.length < 55) throw new Error('Bad authenticator data');
        const idLength = authData.readUInt16BE(53);
        // W3C WebAuthn §6.5.1 caps credentialId length at 1023 bytes (must be non-empty).
        if (idLength < 1 || idLength > 1023 || 55 + idLength > authData.length) throw new Error('Bad authenticator data');
        out.credentialId = Buffer.from(authData.subarray(55, 55 + idLength));
        out.publicKey = cborDecode(authData, 55 + idLength).value;
    }
    return out;
}

/** Single-use bounded challenge store (2-minute TTL, evicts auth challenges before register challenges). */
export function createChallengeStore({ now = Date.now } = {}) {
    const challenges = new Map();

    function issue(kind, session = null) {
        const t = now();
        for (const [key, value] of challenges) {
            if (value.expires < t) challenges.delete(key);
        }
        while (challenges.size >= MAX_CHALLENGES) {
            let victim = null;
            for (const [key, value] of challenges) {
                if (value.kind === 'auth') { victim = key; break; }
            }
            challenges.delete(victim ?? challenges.keys().next().value);
        }
        const challenge = randomId(32);
        challenges.set(challenge, { kind, expires: t + CHALLENGE_MS, session: session?.hash || null });
        return challenge;
    }

    function take(challenge, kind, session = null) {
        const entry = challenges.get(challenge);
        challenges.delete(challenge);
        if (!entry || entry.kind !== kind || entry.expires < now()) return false;
        return kind !== 'register' || entry.session === session?.hash;
    }

    return { issue, take };
}

/** Checks the browser's part of the reply. The challenge is consumed first, whatever happens next. */
function verifyClientData(body, type, origin, kind, session, takeChallenge) {
    const raw = unb64u(body?.clientDataJSON);
    let clientData;
    try {
        clientData = JSON.parse(raw.toString('utf8'));
    } catch {
        throw new Error('Bad client data');
    }
    if (typeof clientData?.challenge !== 'string' || !takeChallenge(clientData.challenge, kind, session)) {
        throw new Error('Expired or reused request');
    }
    if (clientData.type !== type) throw new Error('Wrong kind of request');
    if (clientData.origin !== origin) throw new Error('Wrong address');
    if (clientData.crossOrigin === true) throw new Error('Not allowed from another site');
    return { raw, clientData };
}

/** Verifies a WebAuthn registration response and returns a normalized credential record. */
export function verifyRegistration({ body, host, origin, session, store, takeChallenge, now = Date.now }) {
    verifyClientData(body, 'webauthn.create', origin, 'register', session, takeChallenge);
    const attestation = cborDecode(unb64u(body?.attestationObject)).value;
    if (!(attestation instanceof Map) || !Buffer.isBuffer(attestation.get('authData'))) throw new Error('Bad attestation');
    const auth = parseAuthData(attestation.get('authData'));
    if (!auth.rpIdHash.equals(sha256(host))) throw new Error('Passkey is for another address');
    if (!(auth.flags & FLAG_PRESENT) || !(auth.flags & FLAG_VERIFIED)) throw new Error('Passkey verification (or device passcode) is needed');
    if (!auth.credentialId || !auth.publicKey) throw new Error('No passkey in the reply');
    const id = b64u(auth.credentialId);
    if (body.id !== id) throw new Error('Passkey id mismatch');
    // Enforce global credential ID uniqueness across all accounts
    if (store.findAccountByCredentialId(id)) throw new Error('Already set up');
    const { alg, jwk } = coseToJwk(auth.publicKey);
    crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const transports = Array.isArray(body.transports) ? body.transports.filter(t => typeof t === 'string').slice(0, 6) : [];
    return { id, alg, jwk, signCount: auth.signCount, transports, created: now(), lastUsed: null, label: 'Device', rpId: host };
}

/** Verifies a WebAuthn authentication assertion purely, returning state updates for the caller to commit. */
export function verifyAssertion({ body, host, origin, store, takeChallenge, now = Date.now }) {
    const { raw } = verifyClientData(body, 'webauthn.get', origin, 'auth', null, takeChallenge);
    const match = store.findAccountByCredentialId(body?.id);
    if (!match) throw new Error('Unknown passkey');
    const { account, credential } = match;
    const failCred = (msg) => {
        const err = new Error(msg);
        err.knownCred = true;
        throw err;
    };
    if (typeof body.userHandle === 'string' && body.userHandle.length > 0 && !safeEqual(body.userHandle, account.id)) {
        failCred('Passkey account mismatch');
    }
    if (credential.rpId && String(credential.rpId).toLowerCase() !== String(host).toLowerCase()) {
        failCred('Passkey is for another address');
    }
    const authData = unb64u(body.authenticatorData);
    const auth = parseAuthData(authData);
    if (!auth.rpIdHash.equals(sha256(host))) failCred('Passkey is for another address');
    if (!(auth.flags & FLAG_PRESENT) || !(auth.flags & FLAG_VERIFIED)) failCred('Passkey verification (or device passcode) is needed');
    if (credential.alg !== -7 && credential.alg !== -257) failCred('Unsupported passkey type');
    const key = crypto.createPublicKey({ key: credential.jwk, format: 'jwk' });
    const expectedType = credential.alg === -7 ? 'ec' : 'rsa';
    if (key.asymmetricKeyType !== expectedType) failCred('Passkey key mismatch');
    if (expectedType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength || 0) < 2048) failCred('Passkey key too weak');
    const signed = Buffer.concat([authData, sha256(raw)]);
    const ok = crypto.verify('sha256', signed, key, unb64u(body.signature));
    if (!ok) failCred('Signature didn\'t match');
    if ((auth.signCount || credential.signCount) && auth.signCount <= credential.signCount) {
        failCred('Passkey counter went backwards');
    }
    return {
        account,
        credential,
        nextSignCount: auth.signCount,
        verifiedAt: now(),
        rpId: host,
    };
}
