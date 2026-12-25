/**
 * Depart Gate: host-issued, account-scoped, single-use pairing & invite codes (pair.json v2).
 *
 * Security invariants:
 *  - Plaintext codes are NEVER persisted to disk (only SHA-256 hex).
 *  - 80 bits of unbiased CSPRNG entropy (16 Crockford-style base32 chars).
 *  - Two kinds:
 *      - `invite` (24h default, 72h max): ONLY for unconfigured accounts (0 passkeys && passwordHash === null).
 *      - `repair` (5m default, 10m max): for existing/admin accounts (new device, hostname change, recovery).
 *  - Strictly single-use: matched account's entry is deleted synchronously before returning success
 *    (only after optional `canRedeem` policy/pin checks pass).
 *  - Rejects symlinks via `lstatSync`; never burns unrelated pending codes on wrong guesses
 *    (80-bit entropy + per-caller Gate rate limits prevent brute force without a code-wiping DoS).
 *  - Transient file excluded from encrypted backups.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../platform.mjs';
import { sha256, sha256hex, unlinkRegularFileSync } from './crypto-utils.mjs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous symbols (no 0/O/1/I)
const CODE_LEN = 16; // 16 * 5 = 80 bits entropy
export const DEFAULT_REPAIR_TTL_MS = 5 * 60000;
export const MAX_REPAIR_TTL_MS = 10 * 60000;
export const DEFAULT_INVITE_TTL_MS = 24 * 60 * 60000;
export const MAX_INVITE_TTL_MS = 72 * 60 * 60000;

export function pairFilePath(statePath) {
    return path.join(path.dirname(statePath), 'pair.json');
}

export function normalizePairCode(raw) {
    const cleaned = String(raw || '').toUpperCase().replace(/[\s-]+/g, '');
    if (cleaned.length !== CODE_LEN) return '';
    for (let i = 0; i < cleaned.length; i++) {
        if (!ALPHABET.includes(cleaned[i])) return '';
    }
    return cleaned;
}

export function formatPairCode(normalized) {
    return String(normalized || '').replace(/(.{4})(?=.)/g, '$1-');
}

function unlinkPairFile(filePath) {
    return unlinkRegularFileSync(filePath, { ignoreErrors: true });
}

function partitionActiveCodes(codes, t) {
    const active = {};
    const entries = [];
    let hadExpired = false;
    for (const [accountId, entry] of Object.entries(codes || {})) {
        if (t < entry.expiresAt) {
            active[accountId] = entry;
            entries.push([accountId, entry]);
        } else {
            hadExpired = true;
        }
    }
    return { active, entries, hadExpired };
}

function validateEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const kind = entry.kind === 'invite' ? 'invite' : (entry.kind === 'repair' ? 'repair' : '');
    const createdAt = Number(entry.createdAt);
    const expiresAt = Number(entry.expiresAt);
    const maxTtl = kind === 'invite' ? MAX_INVITE_TTL_MS : MAX_REPAIR_TTL_MS;
    if (!kind || typeof entry.hash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.hash)) return null;
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= createdAt || (expiresAt - createdAt) > maxTtl) return null;
    return { hash: entry.hash, kind, createdAt, expiresAt };
}

function readRegularPairFile(filePath) {
    let st;
    try {
        st = fs.lstatSync(filePath);
    } catch (err) {
        if (err?.code === 'ENOENT') return { status: 'missing' };
        return { status: 'error' };
    }
    if (!st.isFile()) return { status: 'symlink' };
    let data;
    try {
        data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        unlinkPairFile(filePath);
        return { status: 'missing' };
    }

    if (!data || typeof data !== 'object' || data.version !== 2
        || !data.codes || typeof data.codes !== 'object' || Array.isArray(data.codes)) {
        unlinkPairFile(filePath);
        return { status: 'missing' };
    }
    const codes = {};
    for (const [accountId, rawEntry] of Object.entries(data.codes)) {
        const valid = validateEntry(rawEntry);
        if (valid) codes[accountId] = valid;
    }
    if (Object.keys(codes).length === 0) {
        unlinkPairFile(filePath);
        return { status: 'missing' };
    }
    return { status: 'ok', record: { version: 2, codes } };
}

function writePairRecord(filePath, record) {
    if (!record || !record.codes || Object.keys(record.codes).length === 0) {
        unlinkPairFile(filePath);
        return;
    }
    atomicWriteFileSync(filePath, JSON.stringify({ version: 2, codes: record.codes }, null, 1), { mode: 0o600 });
}

export function createPairingCode({
    statePath,
    accountId = '',
    kind = 'repair',
    ttlMs,
    now = Date.now,
}) {
    const filePath = pairFilePath(statePath);
    const effKind = kind === 'invite' ? 'invite' : 'repair';
    const defaultTtl = effKind === 'invite' ? DEFAULT_INVITE_TTL_MS : DEFAULT_REPAIR_TTL_MS;
    const maxTtl = effKind === 'invite' ? MAX_INVITE_TTL_MS : MAX_REPAIR_TTL_MS;
    const clampedTtl = Math.max(10000, Math.min(maxTtl, Number(ttlMs) || defaultTtl));

    const bytes = crypto.randomBytes(CODE_LEN);
    let normalized = '';
    for (let i = 0; i < CODE_LEN; i++) {
        // 256 is an exact multiple of 32 (ALPHABET.length), so `& 31` is unbiased.
        normalized += ALPHABET[bytes[i] & 31];
    }

    const t = now();
    const existing = readRegularPairFile(filePath);
    const codes = existing.status === 'ok' ? partitionActiveCodes(existing.record.codes, t).active : {};
    const key = String(accountId || '');
    codes[key] = {
        hash: sha256hex(normalized),
        kind: effKind,
        createdAt: t,
        expiresAt: t + clampedTtl,
    };

    writePairRecord(filePath, { version: 2, codes });
    return {
        code: formatPairCode(normalized),
        accountId: key,
        kind: effKind,
        expiresAt: codes[key].expiresAt,
        ttlMs: clampedTtl,
        filePath,
    };
}

export function listActivePairingCodes({ statePath, now = Date.now }) {
    const filePath = pairFilePath(statePath);
    const res = readRegularPairFile(filePath);
    if (res.status !== 'ok') return {};
    const { active, entries, hadExpired } = partitionActiveCodes(res.record.codes, now());
    if (entries.length === 0 || hadExpired) {
        writePairRecord(filePath, { version: 2, codes: active });
    }
    const summary = {};
    for (const [accountId, entry] of entries) {
        summary[accountId] = { kind: entry.kind, createdAt: entry.createdAt, expiresAt: entry.expiresAt };
    }
    return summary;
}

export function verifyAndConsumePairingCode({ statePath, code, now = Date.now, canRedeem = null }) {
    const filePath = pairFilePath(statePath);
    const res = readRegularPairFile(filePath);
    if (res.status === 'symlink' || res.status === 'error') return { ok: false, reason: 'invalid_file' };
    if (res.status !== 'ok') return { ok: false, reason: 'none' };

    const { active, entries: activeEntries, hadExpired } = partitionActiveCodes(res.record.codes, now());
    if (activeEntries.length === 0) {
        unlinkPairFile(filePath);
        return { ok: false, reason: 'expired' };
    }

    const normalized = normalizePairCode(code);
    const actual = sha256(normalized || '__invalid__');
    const validSyntax = normalized.length === CODE_LEN;

    // Constant-time scan over all active codes so response timing doesn't leak which slot matched.
    let matchedId = null;
    let matchedEntry = null;
    for (const [accountId, entry] of activeEntries) {
        const expected = Buffer.from(entry.hash, 'hex');
        const eq = crypto.timingSafeEqual(actual, expected);
        if (validSyntax && eq && matchedId === null) {
            matchedId = accountId;
            matchedEntry = entry;
        }
    }

    if (matchedId === null) {
        // Prune expired codes if any, but NEVER burn unrelated pending invites/codes on wrong guesses.
        if (hadExpired) {
            writePairRecord(filePath, { version: 2, codes: active });
        }
        return { ok: false, reason: 'invalid' };
    }

    // Verify account existence, invite kind, and Tailscale pin BEFORE consuming the code.
    if (typeof canRedeem === 'function') {
        const verdict = canRedeem({ accountId: matchedId, kind: matchedEntry.kind });
        if (verdict && verdict.ok === false) {
            return {
                ok: false,
                reason: verdict.reason || 'rejected',
                error: verdict.error || '',
                accountId: matchedId,
                kind: matchedEntry.kind,
            };
        }
    }

    // Consume matched code BEFORE returning success so replays can never reuse it.
    const nextCodes = { ...active };
    delete nextCodes[matchedId];
    if (Object.keys(nextCodes).length === 0) {
        if (!unlinkPairFile(filePath)) return { ok: false, reason: 'none' };
    } else {
        writePairRecord(filePath, { version: 2, codes: nextCodes });
    }
    return { ok: true, accountId: matchedId, kind: matchedEntry.kind };
}

export function revokePairingCode({ statePath, accountId = '' }) {
    const filePath = pairFilePath(statePath);
    if (!accountId) return unlinkPairFile(filePath);
    const res = readRegularPairFile(filePath);
    if (res.status !== 'ok') return false;
    if (!(accountId in res.record.codes)) return false;
    delete res.record.codes[accountId];
    writePairRecord(filePath, res.record);
    return true;
}
