/**
 * Depart Gate: pure-Node async scrypt password hashing, validation, and identity helpers.
 *
 * Security invariants:
 *  - Always uses async `crypto.scrypt` (never `scryptSync` on the event loop).
 *  - Policy: N=32768, r=8, p=3, keyLen=64, maxmem=64 MiB, 16-byte CSPRNG salt.
 *  - Concurrency semaphore limits in-flight derivations to 2 (overflow -> 429 Retry-After: 1).
 *  - Plaintext and derived key buffers are explicitly zeroed in `finally`.
 *  - Startup dummy hash provides equal-cost verification for unknown/passkey-only accounts.
 */
import crypto from 'node:crypto';

const SCRYPT_VERSION = 1;
export const SCRYPT_N = 32768;
export const SCRYPT_R = 8;
export const SCRYPT_P = 3;
export const SCRYPT_KEYLEN = 64;
export const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_LEN = 16;

export const DEFAULT_PASSWORD_MIN_LENGTH = 12;
const MIN_ALLOWED_PASSWORD_MIN_LENGTH = 4;
const MAX_ALLOWED_PASSWORD_MIN_LENGTH = 128;
const PASSWORD_MAX_LENGTH = 256;
export const MAX_CONCURRENT_SCRYPT = 2;

const VALID_USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const VALID_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const RESERVED_HANDLES = new Set([
    '.',
    '..',
    '_depart-gate',
    'depart.log',
    'voice-presets',
    'voice-storybook',
    'voice-accents',
]);

export class ScryptBusyError extends Error {
    constructor(message = 'Too many sign-in checks at once. Try again in a moment.') {
        super(message);
        this.name = 'ScryptBusyError';
        this.code = 'SCRYPT_BUSY';
        this.status = 429;
        this.retryAfter = 1;
    }
}

let inFlightScrypt = 0;

export function clampPasswordMinLength(val, fallback = DEFAULT_PASSWORD_MIN_LENGTH) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    if (!Number.isInteger(n)) return fallback;
    return Math.max(MIN_ALLOWED_PASSWORD_MIN_LENGTH, Math.min(MAX_ALLOWED_PASSWORD_MIN_LENGTH, n));
}

function deriveScryptAsync(passwordBuf, saltBuf, { N = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P, keyLen = SCRYPT_KEYLEN } = {}) {
    if (inFlightScrypt >= MAX_CONCURRENT_SCRYPT) {
        return Promise.reject(new ScryptBusyError());
    }
    inFlightScrypt += 1;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        inFlightScrypt = Math.max(0, inFlightScrypt - 1);
    };
    return new Promise((resolve, reject) => {
        try {
            crypto.scrypt(passwordBuf, saltBuf, keyLen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, dk) => {
                release();
                if (err) reject(err);
                else resolve(dk);
            });
        } catch (syncErr) {
            release();
            reject(syncErr);
        }
    });
}

function normalizePassword(raw) {
    if (typeof raw !== 'string') return '';
    return raw.normalize('NFC');
}

export function isValidPasswordInput(raw) {
    const pw = normalizePassword(raw);
    return pw.length > 0 && pw.length <= PASSWORD_MAX_LENGTH && !pw.includes('\0');
}

export function validatePassword(raw, { minLength = DEFAULT_PASSWORD_MIN_LENGTH, username = '' } = {}) {
    const pw = normalizePassword(raw);
    const min = clampPasswordMinLength(minLength);
    if (pw.length < min) {
        return { ok: false, error: `Password must be at least ${min} characters.` };
    }
    if (pw.length > PASSWORD_MAX_LENGTH) {
        return { ok: false, error: `Password must be ${PASSWORD_MAX_LENGTH} characters or fewer.` };
    }
    if (pw.includes('\0')) {
        return { ok: false, error: 'Password contains an unsupported character.' };
    }
    const normUser = normalizeUsername(username);
    if (normUser.length >= 2 && pw.toLowerCase().includes(normUser)) {
        return { ok: false, error: 'Password cannot contain your username.' };
    }
    return { ok: true, password: pw };
}

export async function hashPassword(plaintext, { minLength = DEFAULT_PASSWORD_MIN_LENGTH, username = '' } = {}) {
    const check = validatePassword(plaintext, { minLength, username });
    if (!check.ok) throw new Error(check.error);
    const passBuf = Buffer.from(check.password, 'utf8');
    const salt = crypto.randomBytes(SALT_LEN);
    let dk = null;
    try {
        dk = await deriveScryptAsync(passBuf, salt, {
            N: SCRYPT_N,
            r: SCRYPT_R,
            p: SCRYPT_P,
            keyLen: SCRYPT_KEYLEN,
        });
        return `scrypt$v=${SCRYPT_VERSION}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${dk.toString('base64url')}`;
    } finally {
        passBuf.fill(0);
        dk?.fill(0);
    }
}

export function parsePasswordHash(stored) {
    if (typeof stored !== 'string') return null;
    const parts = stored.split('$');
    if (parts.length !== 7 || parts[0] !== 'scrypt' || parts[1] !== 'v=1') return null;
    const N = Number(parts[2]);
    const r = Number(parts[3]);
    const p = Number(parts[4]);
    if (!Number.isInteger(N) || N < 16384 || N > 65536 || (N & (N - 1)) !== 0) return null;
    if (!Number.isInteger(r) || r < 8 || r > 16) return null;
    if (!Number.isInteger(p) || p < 1 || p > 8) return null;
    // OpenSSL scrypt requires 128*r*(N + p + 2) bytes (not just 128*N*r).
    if (128 * r * (N + p + 2) > SCRYPT_MAXMEM) return null;
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(parts[5]) || !/^[A-Za-z0-9_-]{32,256}$/.test(parts[6])) return null;
    const salt = Buffer.from(parts[5], 'base64url');
    const dk = Buffer.from(parts[6], 'base64url');
    if (salt.length < 16 || dk.length < 32 || dk.length > 128) return null;
    const needsRehash = N < SCRYPT_N || r < SCRYPT_R || p < SCRYPT_P || dk.length < SCRYPT_KEYLEN;
    return { version: 1, N, r, p, salt, dk, needsRehash };
}

// Per-process random dummy hash with the exact current scrypt policy.
// Verifying against this performs identical CPU/memory work for unknown or passkey-only accounts.
const DUMMY_HASH = `scrypt$v=${SCRYPT_VERSION}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${crypto.randomBytes(SALT_LEN).toString('base64url')}$${crypto.randomBytes(SCRYPT_KEYLEN).toString('base64url')}`;

export async function verifyPassword(plaintext, storedHash) {
    const parsed = parsePasswordHash(storedHash);
    if (!parsed) return { ok: false, needsRehash: false };
    const pw = normalizePassword(plaintext);
    if (!pw || pw.length > PASSWORD_MAX_LENGTH || pw.includes('\0')) {
        // Equal-cost dummy work so direct callers never expose a timing oracle on invalid shapes.
        await verifyPasswordDummy('depart-dummy-password-check');
        return { ok: false, needsRehash: false };
    }
    const passBuf = Buffer.from(pw, 'utf8');
    let derived = null;
    try {
        derived = await deriveScryptAsync(passBuf, parsed.salt, {
            N: parsed.N,
            r: parsed.r,
            p: parsed.p,
            keyLen: parsed.dk.length,
        });
        const ok = derived.length === parsed.dk.length && crypto.timingSafeEqual(derived, parsed.dk);
        return { ok, needsRehash: ok && parsed.needsRehash };
    } finally {
        passBuf.fill(0);
        derived?.fill(0);
    }
}

export async function verifyPasswordDummy(plaintext) {
    const pw = normalizePassword(plaintext);
    const safePw = (pw && pw.length <= PASSWORD_MAX_LENGTH && !pw.includes('\0')) ? pw : 'depart-dummy-password-check';
    await verifyPassword(safePw, DUMMY_HASH);
    return { ok: false, needsRehash: false };
}

export function normalizeUsername(raw) {
    return String(raw ?? '').trim().toLowerCase();
}

export function isValidUsername(raw) {
    return VALID_USERNAME_RE.test(normalizeUsername(raw));
}

export function isReservedHandle(handle) {
    const h = String(handle ?? '').trim().toLowerCase();
    if (!h) return true;
    if (RESERVED_HANDLES.has(h)) return true;
    if (h.startsWith('_') || h.startsWith('.') || h.startsWith('voice-')) return true;
    if (h.includes('..') || h.includes('/') || h.includes('\\')) return true;
    return false;
}

export function isValidHandle(handle) {
    return typeof handle === 'string' && VALID_HANDLE_RE.test(handle) && !isReservedHandle(handle);
}

export function handleFromUsername(username) {
    const clean = normalizeUsername(username)
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[-_]+|[-_]+$/g, '')
        .slice(0, 28);
    if (!clean || !VALID_HANDLE_RE.test(clean) || isReservedHandle(clean)) return 'user';
    return clean;
}
