/**
 * Standalone server utilities for path confinement, backend auth headers,
 * and PNG tEXt character card parsing (zero native dependencies).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import sanitize from 'sanitize-filename';
import { atomicWriteFileSync, isPathContained, safeChmodSync, safeMkdirSync } from './platform.mjs';

export { atomicWriteFileSync };

export function isPathUnderParent(parent, child) {
    return isPathContained(parent, child, { allowEqual: false });
}

/** Symlink-safe path confinement: verifies both lexical containment and realpath containment. */
export function isRealPathUnderParent(parent, child) {
    if (!isPathUnderParent(parent, child)) return false;
    try {
        const realParent = fs.realpathSync(parent);
        const realChild = fs.realpathSync(child);
        return isPathUnderParent(realParent, realChild);
    } catch {
        return false;
    }
}

/** True iff `filePath` is an existing regular file (not a symlink) whose realpath stays under `parentDir`. */
export async function isSafeRegularFileUnder(parentDir, filePath) {
    if (!parentDir || !filePath || !isPathUnderParent(parentDir, filePath)) return false;
    try {
        const lst = await fs.promises.lstat(filePath);
        return lst.isFile() && isRealPathUnderParent(parentDir, filePath);
    } catch {
        return false;
    }
}

/**
 * Synchronous symlink-safe check: true iff `filePath` is an existing regular file
 * (or directory when `expect: 'dir'`) whose realpath stays strictly under `parentDir`.
 */
export function isSafeRegularFileUnderSync(parentDir, filePath, { expect = 'file' } = {}) {
    if (!parentDir || !filePath || !isPathUnderParent(parentDir, filePath)) return false;
    try {
        const lst = fs.lstatSync(filePath);
        const typeOk = (expect === 'dir' || expect === 'directory') ? lst.isDirectory() : lst.isFile();
        return typeOk && isRealPathUnderParent(parentDir, filePath);
    } catch {
        return false;
    }
}

/** Symlink-safe async regular-file unlink strictly confined under `parentDir`. */
export async function safeUnlinkUnder(parentDir, filePath) {
    if (!(await isSafeRegularFileUnder(parentDir, filePath))) return false;
    try {
        await fs.promises.unlink(filePath);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

export function safeFileName(name) {
    return sanitize(String(name || '')).trim();
}

/** Returns the first existing directory/path in `candidates`, falling back to the first non-empty candidate. */
export function pickExisting(candidates) {
    for (const dir of candidates) {
        if (dir && fs.existsSync(dir)) return dir;
    }
    return candidates.find(Boolean) || '';
}

/**
 * Reads a regular (non-symlink) UTF-8 secret file and returns its trimmed contents,
 * or `''` when absent, unreadable, or a symlink/directory.
 */
export function readRegularSecret(filePath, { existsSync = fs.existsSync } = {}) {
    try {
        if (!filePath || !existsSync(filePath)) return '';
        const lst = fs.lstatSync(filePath);
        if (!lst.isFile()) return '';
        return fs.readFileSync(filePath, 'utf8').trim();
    } catch {
        return '';
    }
}

/**
 * Fail-closed regular-file secret reader/creator.
 * Reads an existing non-symlink secret file (refusing symlinks, directories, and
 * other non-regular files) or creates a new 0600 secret file with O_NOFOLLOW + wx.
 */
export function readOrCreateSecretFile(filePath, options = {}) {
    if (!filePath || typeof filePath !== 'string') {
        throw new Error('Secret file path is required.');
    }
    const opts = typeof options === 'number' ? { bytes: options } : (options || {});
    const bytes = Number.isInteger(opts.bytes) && opts.bytes > 0 ? opts.bytes : 24;
    const encoding = typeof opts.encoding === 'string' && opts.encoding ? opts.encoding : 'hex';
    const trailingNewline = Boolean(opts.trailingNewline);
    const mode = opts.mode ?? 0o600;
    const dirMode = opts.dirMode ?? 0o700;
    const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

    const assertRegular = () => {
        const lst = fs.lstatSync(filePath);
        if (!lst.isFile() || lst.isSymbolicLink()) {
            throw new Error(`Refusing to use non-regular or symlinked secret file: ${filePath}`);
        }
    };

    const readExistingNoFollow = () => {
        const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
        try {
            const fst = fs.fstatSync(fd);
            if (!fst.isFile()) {
                throw new Error(`Refusing to use non-regular or symlinked secret file: ${filePath}`);
            }
            return fs.readFileSync(fd, 'utf8').trim();
        } finally {
            fs.closeSync(fd);
        }
    };

    let existingRegular = false;
    try {
        assertRegular();
        existingRegular = true;
        const val = readExistingNoFollow();
        if (val) return val;
    } catch (err) {
        if (err?.code === 'ELOOP') {
            throw new Error(`Refusing to use non-regular or symlinked secret file: ${filePath}`);
        }
        if (err?.code !== 'ENOENT') throw err;
    }

    const secret = crypto.randomBytes(bytes).toString(encoding);
    const payload = trailingNewline ? `${secret}\n` : secret;
    safeMkdirSync(path.dirname(filePath), { mode: dirMode });

    if (!existingRegular) {
        try {
            const fd = fs.openSync(
                filePath,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
                mode,
            );
            try {
                fs.writeFileSync(fd, payload, 'utf8');
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            safeChmodSync(filePath, mode);
            return secret;
        } catch (err) {
            if (err?.code === 'ELOOP') {
                throw new Error(`Refusing to use non-regular or symlinked secret file: ${filePath}`);
            }
            if (err?.code !== 'EEXIST') throw err;
            assertRegular();
            const val = readExistingNoFollow();
            if (val) return val;
        }
    }

    assertRegular();
    atomicWriteFileSync(filePath, payload, { mode });
    return secret;
}

/** Resolves an existing path via `realpathSync`, falling back to `path.resolve` if absent. */
export function canonicalExistingPath(filePath) {
    if (!filePath) return '';
    try {
        return fs.realpathSync(filePath);
    } catch {
        return path.resolve(filePath);
    }
}

/**
 * Per-server optional KoboldCpp/OpenAI-compat bearer key resolver with mtime caching.
 * Avoids any process-wide mutable auth singletons and respects `config.mjs` env boundaries.
 */
export function createKcppAuth({ apiKey, passwordFile = '', backend = 'koboldcpp' } = {}) {
    const explicitKey = apiKey !== undefined && apiKey !== null ? String(apiKey) : undefined;
    const configuredFile = String(passwordFile || '');
    const isKobold = backend === 'koboldcpp';
    let cachedPath = null;
    let cachedSig = '';
    let cachedKey = null;

    function resolveKey() {
        if (explicitKey !== undefined) return explicitKey;
        if (!isKobold || !configuredFile) return '';
        try {
            const lst = fs.lstatSync(configuredFile);
            if (!lst.isFile()) {
                cachedPath = configuredFile;
                cachedSig = '';
                cachedKey = '';
                return '';
            }
            const sig = `${lst.ino}:${lst.size}:${lst.mtimeMs}`;
            if (cachedKey !== null && cachedPath === configuredFile && cachedSig === sig) {
                return cachedKey;
            }
            cachedKey = fs.readFileSync(configuredFile, 'utf8').trim();
            cachedPath = configuredFile;
            cachedSig = sig;
        } catch {
            cachedPath = configuredFile;
            cachedSig = '';
            cachedKey = '';
        }
        return cachedKey;
    }

    return { resolveKey };
}

/**
 * Safely reads a JSON plain object (`!Array.isArray`), returning `{}` when missing,
 * non-regular (with `requireRegularFile: true`), unreadable, or invalid.
 * Set `throwOnParseError: true` to rethrow `JSON.parse` syntax errors (e.g. explicit config files).
 */
export function readJsonObjectSync(filePath, {
    existsSync = fs.existsSync,
    readFileSync = (p) => fs.readFileSync(p, 'utf8'),
    requireRegularFile = false,
    throwOnParseError = false,
} = {}) {
    if (!filePath) return {};
    if (requireRegularFile) {
        try {
            const lst = fs.lstatSync(filePath);
            if (!lst.isFile()) return {};
        } catch {
            return {};
        }
    } else if (!existsSync(filePath)) {
        return {};
    }
    let raw;
    try {
        raw = readFileSync(filePath);
    } catch {
        return {};
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        if (throwOnParseError) throw err;
        return {};
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function toBufferView(value) {
    if (Buffer.isBuffer(value)) return value;
    if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return Buffer.from(value);
}

/**
 * Reads an HTTP Response body with a strict byte ceiling, pre-rejecting oversized
 * Content-Length headers, cancelling overflowing streams, and supporting non-stream
 * arrayBuffer() / text() fallbacks.
 */
export async function readBoundedBody(res, maxBytes, {
    strictContentLength = false,
    zeroFill = false,
    cancelOnReadError = true,
    onOverflow = null,
} = {}) {
    const makeOverflowError = () => (
        typeof onOverflow === 'function'
            ? onOverflow()
            : Object.assign(new Error('Response body exceeds size limit'), { code: 'BODY_TOO_LARGE' })
    );
    const rawCl = String(res?.headers?.get?.('content-length') || '').trim();
    if (rawCl) {
        const over = strictContentLength
            ? (!/^\d+$/.test(rawCl) || Number(rawCl) > maxBytes)
            : (Number(rawCl) > maxBytes);
        if (over) {
            try { await res.body?.cancel?.(); } catch { /* ignore */ }
            throw makeOverflowError();
        }
    }
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        let overflowed = false;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                const chunk = toBufferView(value);
                total += chunk.length;
                if (total > maxBytes) {
                    overflowed = true;
                    if (zeroFill) chunk.fill(0);
                    try { await reader.cancel(); } catch { /* ignore */ }
                    throw makeOverflowError();
                }
                chunks.push(chunk);
            }
            return Buffer.concat(chunks, total);
        } catch (err) {
            if (!overflowed && cancelOnReadError) {
                try { await reader.cancel(); } catch { /* ignore */ }
            }
            throw err;
        } finally {
            if (zeroFill) {
                for (const c of chunks) c.fill(0);
            }
            try { reader.releaseLock?.(); } catch { /* ignore */ }
        }
    }
    const buf = typeof res.arrayBuffer === 'function'
        ? toBufferView(await res.arrayBuffer())
        : (typeof res.text === 'function' ? Buffer.from(await res.text(), 'utf8') : Buffer.alloc(0));
    if (buf.length > maxBytes) {
        if (zeroFill) buf.fill(0);
        throw makeOverflowError();
    }
    return buf;
}

/**
 * Quiet GET JSON fetch with timeout, 256 KiB streaming cap, and `redirect: 'error'`.
 * Never throws; returns `{ ok, status, json }`.
 */
export async function fetchJsonQuiet(url, { headers = {}, timeoutMs = 1500, maxBytes = 256 * 1024, fetchImpl = globalThis.fetch } = {}) {
    try {
        const res = await fetchImpl(url, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(timeoutMs),
            redirect: 'error',
        });
        let buf;
        try {
            buf = await readBoundedBody(res, maxBytes);
        } catch (err) {
            if (err?.code === 'BODY_TOO_LARGE') {
                return { ok: false, status: res.status, json: null };
            }
            throw err;
        }
        const raw = buf.toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        return { ok: res.ok, status: res.status, json };
    } catch {
        return { ok: false, status: 0, json: null };
    }
}

/* ------------------------------------------------------------------ */
/* Pure-Node PNG tEXt chunk reader/writer for V2/V3 character cards   */
/* ------------------------------------------------------------------ */
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([lenBuf, body, crcBuf]);
}

function parsePngChunks(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
        throw new Error('Invalid PNG signature');
    }
    const chunks = [];
    let offset = 8;
    while (offset + 12 <= buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buf.length) break;
        chunks.push({ type, data: buf.subarray(dataStart, dataEnd) });
        offset = dataEnd + 4;
        if (type === 'IEND') break;
    }
    return chunks;
}

function parseTextKeyword(chunk) {
    if (chunk.type !== 'tEXt') return null;
    const nil = chunk.data.indexOf(0);
    if (nil <= 0) return null;
    return {
        keyword: chunk.data.subarray(0, nil).toString('latin1').toLowerCase(),
        text: chunk.data.subarray(nil + 1).toString('latin1'),
    };
}

function pickCardCore(primary, secondary) {
    return {
        name: primary.name || secondary.name || '',
        description: primary.description ?? secondary.description ?? '',
        personality: primary.personality ?? secondary.personality ?? '',
        scenario: primary.scenario ?? secondary.scenario ?? '',
        first_mes: primary.first_mes ?? secondary.first_mes ?? '',
        mes_example: primary.mes_example ?? secondary.mes_example ?? '',
    };
}

function makeCardTextChunk(keyword, obj) {
    return makePngChunk('tEXt', Buffer.concat([
        Buffer.from(`${keyword}\0`, 'latin1'),
        Buffer.from(Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'), 'latin1'),
    ]));
}

/**
 * True iff `buf` starts with the 8-byte PNG signature.
 */
export function isPngBuffer(buf) {
    return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG);
}

/**
 * Reads all PNG `tEXt` chunks into a null-prototype map keyed by lowercase keyword.
 */
export function readPngTextChunks(pngBuffer) {
    const chunks = parsePngChunks(pngBuffer);
    const out = Object.create(null);
    for (const chunk of chunks) {
        const entry = parseTextKeyword(chunk);
        if (!entry || !entry.keyword) continue;
        out[entry.keyword] = entry.text;
    }
    return out;
}

/**
 * Reads a V3 (`ccv3`) or V2 (`chara`) character card JSON embedded in a PNG.
 */
export function readPngCard(pngBuffer) {
    const texts = readPngTextChunks(pngBuffer);
    const raw = texts.ccv3 || texts.chara;
    if (!raw) return null;
    const json = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    const data = json.data || json;
    const core = pickCardCore(data, json);
    return {
        ...core,
        chat: json.chat || '',
        create_date: json.create_date || '',
        tags: Array.isArray(data.tags) ? data.tags : [],
        spec: json.spec || 'chara_card_v2',
        spec_version: json.spec_version || '2.0',
        data: {
            ...core,
            creator_notes: data.creator_notes ?? '',
            system_prompt: data.system_prompt ?? '',
            post_history_instructions: data.post_history_instructions ?? '',
            tags: Array.isArray(data.tags) ? data.tags : [],
            extensions: (data.extensions && typeof data.extensions === 'object') ? data.extensions : {},
        },
        _raw: json,
    };
}

/** Creates a minimal valid 1x1 dark PNG buffer (used when creating Depart Narrator.png from scratch). */
function makeMinimalPng() {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0); // width = 1
    ihdr.writeUInt32BE(1, 4); // height = 1
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 2;  // RGB
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    const rawPixel = Buffer.from([0, 0x16, 0x17, 0x1b]); // filter=0, dark #16171b
    const idat = zlib.deflateSync(rawPixel);
    return Buffer.concat([
        PNG_SIG,
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', idat),
        makePngChunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * Embeds a V2 (`chara`) + V3 (`ccv3`) character card JSON into a PNG buffer.
 */
export function writePngCard(cardData, basePng = null) {
    const source = basePng ? parsePngChunks(basePng) : parsePngChunks(makeMinimalPng());
    const filtered = source.filter(c => {
        const entry = parseTextKeyword(c);
        return !entry || (entry.keyword !== 'chara' && entry.keyword !== 'ccv3');
    });
    const data = cardData.data || {};
    const core = pickCardCore(cardData, data);
    const v2 = {
        ...(cardData._raw || {}),
        spec: 'chara_card_v2',
        spec_version: '2.0',
        ...core,
        chat: cardData.chat ?? '',
        create_date: cardData.create_date || new Date().toISOString(),
        data: {
            ...(cardData._raw?.data || {}),
            ...data,
            ...core,
            extensions: (data.extensions && typeof data.extensions === 'object') ? data.extensions : (cardData._raw?.data?.extensions || {}),
        },
    };
    const v3 = { ...v2, spec: 'chara_card_v3', spec_version: '3.0' };
    const charaChunk = makeCardTextChunk('chara', v2);
    const ccv3Chunk = makeCardTextChunk('ccv3', v3);

    const out = [PNG_SIG];
    let wroteMeta = false;
    for (const chunk of filtered) {
        if (chunk.type === 'IEND') {
            out.push(charaChunk, ccv3Chunk);
            wroteMeta = true;
        }
        out.push(makePngChunk(chunk.type, chunk.data));
    }
    if (!wroteMeta) {
        out.push(charaChunk, ccv3Chunk, makePngChunk('IEND', Buffer.alloc(0)));
    }
    return Buffer.concat(out);
}
