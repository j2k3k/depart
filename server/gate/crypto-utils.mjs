/**
 * Depart Gate: Zero-UI-dependency crypto and symlink-safe file helpers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
export const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const randomId = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export function safeEqual(a, b) {
    return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

/**
 * Unlinks `filePath` ONLY if it is a regular file (never follows or unlinks symlinks).
 * Returns `true` iff a regular file was unlinked, or `false` when absent or non-regular.
 */
export function unlinkRegularFileSync(filePath, { ignoreErrors = false } = {}) {
    try {
        const st = fs.lstatSync(filePath);
        if (!st.isFile()) return false;
        fs.unlinkSync(filePath);
        return true;
    } catch (err) {
        if (err?.code === 'ENOENT' || ignoreErrors) return false;
        throw err;
    }
}
