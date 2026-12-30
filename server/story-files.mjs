/**
 * Unified story, book, character, and image disk access for Depart routes and relay.
 * Single source of truth for path confinement, 16 MB-safe JSONL header readers,
 * open-Try-aware image reference scanning, Try marker checks, and APFS backups.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    isPathUnderParent, isRealPathUnderParent, isSafeRegularFileUnderSync,
    safeFileName, safeUnlinkUnder,
} from './util.mjs';
import { safeChmodSync, safeMkdirSync } from './platform.mjs';
import { MEDIA_SANDBOX_CSP } from './middleware/security.mjs';
import { MEMORY_URL_RE, STAGED_URL_RE } from '../shared/lib/constants.js';

export { MEMORY_URL_RE };
export const TRY_BOOK_RE = /^Chat Book Depart Try [0-9a-f-]{16,36}$/i;
export const TRY_CHAT_RE = /^Depart Try [0-9a-f-]{36}$/i;
export const PAINTED_IMAGE_EXT_RE = /(?:jpg|png|webp)/i;
export const SAFE_USER_IMAGE_EXT = /\.(?:jpe?g|png|webp|gif|avif)$/i;
const BACKUP_THROTTLE_MS = 60_000;
const MAX_BACKUPS_PER_STORY = 25;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
const PAINTED_URL_END_RE = new RegExp(`/depart-[\\w.-]+\\.${PAINTED_IMAGE_EXT_RE.source}$`, 'i');
const PAINTED_INLINE_IMAGE_RE = new RegExp(
    `(?:\\/)?user\\/images\\/[^"'<>\\)\\r\\n\\\\]+\\/depart-[\\w.-]+\\.${PAINTED_IMAGE_EXT_RE.source}`,
    'gi',
);
export const ANY_INLINE_IMAGE_RE = /(?:\/)?user\/images\/[^"'<>)\r\n\\]+\.(?:jpe?g|png|webp|gif|avif)/gi;
const TRY_STRING_MARKER_RE = /"depart_try_id"\s*:|"tryId"\s*:\s*"[^"]+"|"tryPictureCards"\s*:/;

export function safeErrMsg(err, fallback = 'Operation failed') {
    return err?.status && err.status < 500 ? String(err.message || fallback) : fallback;
}

export function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function sendRouteError(res, err, fallback, defaultStatus = 500) {
    if (err?.code === 'ENAMETOOLONG') {
        return res.status(400).json({ error: 'Filename is too long' });
    }
    return res.status(err?.status || defaultStatus).json({ error: safeErrMsg(err, fallback) });
}

export function charFolder(avatarUrl) {
    const raw = String(avatarUrl || '').replace(/\.png$/i, '');
    const safe = safeFileName(raw);
    if (!safe) throw Object.assign(new Error('Invalid character avatar'), { status: 400 });
    return safe;
}

export function storyFileName(fileName) {
    const raw = String(fileName || '').replace(/\.jsonl$/i, '');
    const safe = safeFileName(raw);
    if (!safe) throw Object.assign(new Error('Invalid story filename'), { status: 400 });
    return safe;
}

/**
 * Verifies that `targetPath` (when present, or always when `mustExist: true`) is a regular
 * file or directory (never a symlink) whose realpath stays strictly under `parentDir`.
 * Returns the `fs.Stats` from `lstatSync` when present, or `null` on `ENOENT` when `!mustExist`.
 */
export function assertSafeExistingPath(parentDir, targetPath, {
    expect = 'file',
    label = 'path',
    mustExist = false,
    notFoundStatus = 404,
    invalidStatus = 400,
} = {}) {
    let lst;
    try {
        lst = fs.lstatSync(targetPath);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            if (mustExist) {
                const msg = label ? `${label[0].toUpperCase()}${label.slice(1)} not found` : 'Not found';
                throw Object.assign(new Error(msg), { status: notFoundStatus });
            }
            return null;
        }
        throw err;
    }
    const typeOk = (expect === 'dir' || expect === 'directory') ? lst.isDirectory() : lst.isFile();
    if (!typeOk || !isRealPathUnderParent(parentDir, targetPath)) {
        throw Object.assign(new Error(`Invalid ${label}`), { status: invalidStatus });
    }
    return lst;
}

/**
 * Safely writes a new user image inside `subDir` under `parentDir`.
 * Rejects lexical traversal and symlinked directories (including TOCTOU races
 * across `safeMkdirSync`) with HTTP 400 errors, and uses exclusive create
 * (`flag: 'wx', mode: 0o600`) so existing files or symlinks are never overwritten.
 */
export function writeSafeUserImage(parentDir, subDir, targetPath, bytes) {
    if (!parentDir || !subDir || !isPathUnderParent(parentDir, subDir)) {
        throw Object.assign(new Error('Invalid image folder'), { status: 400 });
    }
    assertSafeExistingPath(parentDir, subDir, { expect: 'dir', label: 'image folder' });
    safeMkdirSync(subDir, { mode: 0o700 });
    if (!isSafeRegularFileUnderSync(parentDir, subDir, { expect: 'dir' })) {
        throw Object.assign(new Error('Invalid image folder'), { status: 400 });
    }
    if (!targetPath || !isPathUnderParent(parentDir, targetPath) || !isPathUnderParent(subDir, targetPath)) {
        throw Object.assign(new Error('Invalid image path'), { status: 400 });
    }
    fs.writeFileSync(targetPath, bytes, { flag: 'wx', mode: 0o600 });
}

/**
 * Serves an in-memory image buffer with strict sandbox headers (`MEDIA_SANDBOX_CSP`,
 * `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
 * no `ETag`) and a `Content-Type` inferred via `detectExt(bytes)` (defaults to `image/jpeg`).
 */
export function sendSandboxedImage(res, bytes, detectExt) {
    const ext = typeof detectExt === 'function' ? detectExt(bytes) : '';
    const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');
    res.set({
        'Content-Type': mime,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': MEDIA_SANDBOX_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
    });
    res.removeHeader('ETag');
    res.end(bytes);
}

export function resolveChatPath(dirs, avatarUrl, fileName) {
    const dir = path.join(dirs.chats, charFolder(avatarUrl));
    const file = path.join(dir, `${storyFileName(fileName)}.jsonl`);
    if (!isPathUnderParent(dirs.chats, file)) {
        throw Object.assign(new Error('Invalid story path'), { status: 400 });
    }
    assertSafeExistingPath(dirs.chats, dir, { expect: 'dir', label: 'story path' });
    assertSafeExistingPath(dirs.chats, file, { expect: 'file', label: 'story path' });
    return file;
}

/** Non-throwing variant of `resolveChatPath`; returns the resolved `.jsonl` path or `''` on invalid input. */
export function tryResolveChatPath(dirs, avatarUrl, fileName) {
    if (!dirs?.chats || !avatarUrl || !fileName) return '';
    try {
        return resolveChatPath(dirs, avatarUrl, fileName);
    } catch {
        return '';
    }
}

export function resolveBookPath(dirs, bookName) {
    const raw = String(bookName || '').replace(/\.json$/i, '');
    const safe = safeFileName(raw);
    if (!safe) throw Object.assign(new Error('Invalid book name'), { status: 400 });
    const file = path.join(dirs.worlds, `${safe}.json`);
    if (!isPathUnderParent(dirs.worlds, file)) {
        throw Object.assign(new Error('Invalid book path'), { status: 400 });
    }
    assertSafeExistingPath(dirs.worlds, file, { expect: 'file', label: 'book path' });
    return { safe, file };
}

export function resolveCharPath(dirs, avatarUrl) {
    const raw = String(avatarUrl || '').replace(/\.png$/i, '');
    const safe = safeFileName(raw);
    if (!safe) throw Object.assign(new Error('Invalid character name'), { status: 400 });
    const file = path.join(dirs.characters, `${safe}.png`);
    if (!isPathUnderParent(dirs.characters, file)) {
        throw Object.assign(new Error('Invalid character path'), { status: 400 });
    }
    assertSafeExistingPath(dirs.characters, file, { expect: 'file', label: 'character path' });
    return { safe, avatar: `${safe}.png`, file };
}

export function readJsonlFile(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = [];
    for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        lines.push(JSON.parse(line));
    }
    return lines;
}

export function serializeJsonl(lines) {
    return lines.map(l => JSON.stringify(l)).join('\n') + '\n';
}

/**
 * Reads line 0 of a JSONL story file synchronously up to `maxBytes` (default 16 MB).
 */
function readFirstLine(filePath, { maxBytes = MAX_HEADER_BYTES } = {}) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const chunks = [];
        const buf = Buffer.alloc(16384);
        let pos = 0;
        while (pos < maxBytes) {
            const bytes = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes - pos), pos);
            if (!bytes) break;
            const nl = buf.indexOf(0x0a, 0);
            if (nl >= 0 && nl < bytes) {
                chunks.push(Buffer.from(buf.subarray(0, nl)));
                break;
            }
            chunks.push(Buffer.from(buf.subarray(0, bytes)));
            pos += bytes;
        }
        return Buffer.concat(chunks).toString('utf8').trim();
    } finally {
        fs.closeSync(fd);
    }
}

export function readHeaderSync(filePath, opts) {
    const first = readFirstLine(filePath, opts);
    return first ? JSON.parse(first) : {};
}

/**
 * Reads and parses line 0 (JSON header) of a story file asynchronously without loading the whole file.
 */
export async function readHeaderAsync(filePath, { maxBytes = MAX_HEADER_BYTES } = {}) {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
    let text = '';
    try {
        for await (const chunk of stream) {
            const i = chunk.indexOf('\n');
            if (i >= 0) { text += chunk.slice(0, i); break; }
            text += chunk;
            if (text.length > maxBytes) throw new Error('Header too long');
        }
    } finally {
        stream.destroy();
    }
    return JSON.parse(text);
}

export function isTryArtifact({ baseName = '', meta = null, serialized = '' } = {}) {
    const dep = (meta && typeof meta === 'object')
        ? (meta.chat_metadata?.depart ?? meta.depart ?? meta)
        : null;
    const cleanBase = baseName ? String(baseName).replace(/\.jsonl$/i, '') : '';
    return Boolean(
        dep?.tryId
        || dep?.forkOf?.temporary
        || dep?.tryPictureCards
        || (cleanBase && TRY_CHAT_RE.test(cleanBase) && !dep?.forkOf?.keptAt)
        || (serialized ? (MEMORY_URL_RE.test(String(serialized)) || STAGED_URL_RE.test(String(serialized))) : false),
    );
}

export function containsTryMarker(obj) {
    const seen = new WeakSet();
    const walk = (val) => {
        if (val == null) return false;
        if (typeof val === 'string') {
            return MEMORY_URL_RE.test(val) || STAGED_URL_RE.test(val) || TRY_STRING_MARKER_RE.test(val);
        }
        if (typeof val !== 'object') return false;
        if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) return false;
        if (seen.has(val)) return false;
        seen.add(val);
        if (Array.isArray(val)) {
            for (let i = 0; i < val.length; i++) {
                if (walk(val[i])) return true;
            }
            return false;
        }
        for (const [k, v] of Object.entries(val)) {
            if (v === undefined) continue;
            if (k === 'depart_try_id' || k === 'tryPictureCards') return true;
            if (k === 'tryId' && typeof v === 'string' && v.length > 0) return true;
            if (k === 'forkOf' && v && typeof v === 'object' && !Array.isArray(v) && v.temporary === true) return true;
            if (MEMORY_URL_RE.test(k) || STAGED_URL_RE.test(k)) return true;
            if (walk(v)) return true;
        }
        return false;
    };
    return walk(obj);
}

export function collectImageRefsInValue(val, out = new Set(), { paintedOnly = false } = {}) {
    const seen = new WeakSet();
    const inlineRe = paintedOnly ? PAINTED_INLINE_IMAGE_RE : ANY_INLINE_IMAGE_RE;
    const scanString = (s) => {
        if (!s.includes('images')) return;
        const norm = s.includes('\\') ? s.replace(/\\/g, '/') : s;
        const trimmed = norm.replace(/^\/+/, '').trim();
        if (trimmed.startsWith('user/images/') && !/[\r\n"'<>]/.test(trimmed)) {
            if (!paintedOnly || PAINTED_URL_END_RE.test(trimmed)) out.add(trimmed);
        }
        for (const m of norm.matchAll(inlineRe)) {
            const clean = m[0].replace(/^\/+/, '').trim();
            if (clean.startsWith('user/images/')) out.add(clean);
        }
    };
    const walk = (v) => {
        if (v == null) return;
        if (typeof v === 'string') {
            scanString(v);
            return;
        }
        if (typeof v !== 'object') return;
        if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return;
        if (seen.has(v)) return;
        seen.add(v);
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) walk(v[i]);
            return;
        }
        if (v instanceof Map) {
            for (const mv of v.values()) walk(mv);
            return;
        }
        if (v instanceof Set) {
            for (const sv of v) walk(sv);
            return;
        }
        for (const prop of Object.values(v)) walk(prop);
    };
    walk(val);
    return out;
}

export function extractBookVoiceAndNames(bookData) {
    const voiceCards = [];
    const cardNames = [];
    for (const entry of Object.values(bookData?.entries || {})) {
        if (!entry || entry.disable) continue;
        if (entry.comment) cardNames.push(String(entry.comment).trim());
        if (entry.depart_voice || entry.depart_personality) {
            const names = [entry.comment, ...(entry.key || [])].map(s => String(s || '').trim()).filter(s => s && !s.startsWith('/'));
            if (names.length) {
                voiceCards.push({
                    label: entry.comment || names[0],
                    names: [...new Set(names)],
                    voice: String(entry.depart_voice || '').trim(),
                    personality: String(entry.depart_personality || '').trim(),
                });
            }
        }
    }
    return { voiceCards, cardNames };
}

export function createStorageState() {
    const lastBackupAt = new Map();
    const charCardCache = new Map(); // filePath -> { stamp, card }

    function maybeWriteBackup(dirs, avatarUrl, filePath) {
        if (!dirs.backups || !fs.existsSync(filePath)) return;
        const now = Date.now();
        const prev = lastBackupAt.get(filePath) || 0;
        if (now - prev < BACKUP_THROTTLE_MS) return;
        const rawKey = safeFileName(`${charFolder(avatarUrl)}_${path.basename(filePath, '.jsonl')}`);
        const key = rawKey.length > 80
            ? `${rawKey.slice(0, 71)}_${crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 8)}`
            : rawKey;
        const ts = new Date(now).toISOString().replace(/[:.]/g, '-');
        const dest = path.join(dirs.backups, `chat_${key}_${ts}.jsonl`);
        // Copy synchronously BEFORE atomicWriteFileSync overwrites filePath so rolling
        // backups always capture the pre-save state (and never race rename on Windows).
        try {
            fs.mkdirSync(dirs.backups, { recursive: true, mode: 0o700 });
            try {
                fs.copyFileSync(filePath, dest, fs.constants.COPYFILE_FICLONE);
            } catch {
                fs.copyFileSync(filePath, dest);
            }
            safeChmodSync(dest, 0o600);
            lastBackupAt.set(filePath, now);
        } catch {
            return; // non-fatal backup failure
        }
        // Only pruning older backups runs asynchronously in the background.
        void (async () => {
            try {
                const prefix = `chat_${key}_`;
                const all = (await fs.promises.readdir(dirs.backups))
                    .filter(f => f.startsWith(prefix) && f.endsWith('.jsonl'))
                    .sort();
                if (all.length > MAX_BACKUPS_PER_STORY) {
                    for (const old of all.slice(0, all.length - MAX_BACKUPS_PER_STORY)) {
                        await safeUnlinkUnder(dirs.backups, path.join(dirs.backups, old)).catch(() => {});
                    }
                }
            } catch { /* non-fatal prune failure */ }
        })();
    }

    function evictUserDir(userRoot) {
        const prefix = userRoot ? path.resolve(userRoot) : '';
        if (!prefix) return;
        const prefixSep = prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`;
        const matches = (k) => {
            const p = path.resolve(String(k || ''));
            return p === prefix || p.startsWith(prefixSep);
        };
        for (const map of [lastBackupAt, charCardCache]) {
            for (const k of [...map.keys()]) {
                if (matches(k)) map.delete(k);
            }
        }
    }

    return { lastBackupAt, charCardCache, maybeWriteBackup, evictUserDir };
}
