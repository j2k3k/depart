/**
 * Zero-dependency, RAM-only ZIP text extractor for the Depart External Importers add-on.
 * Hardened against zip bombs, zip-slip traversal, encrypted archives, and oversized payloads.
 */
import zlib from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CDFH = 0x02014b50;
const SIG_LFH = 0x04034b50;
const TEXT_ENTRY_RE = /\.(?:json|md|txt)$/i;
const IGNORE_ENTRY_RE = /(?:^|\/)(?:__MACOSX(?:\/|$)|\.DS_Store$|Thumbs\.db$)/i;

export const ZIP_LIMITS = Object.freeze({
    maxArchiveBytes: 25 * 1024 * 1024,
    maxEntries: 2000,
    maxTextFiles: 200,
    maxSingleFileBytes: 20 * 1024 * 1024,
    maxTotalOutBytes: 40 * 1024 * 1024,
    maxRatioOver1MB: 100,
});

export function isZipBuffer(buf) {
    return Buffer.isBuffer(buf)
        && buf.length >= 4
        && buf[0] === 0x50 && buf[1] === 0x4b
        && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
}

function findEocdOffset(buf) {
    const minOff = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOff; i--) {
        if (buf.readUInt32LE(i) === SIG_EOCD) {
            const commentLen = buf.readUInt16LE(i + 20);
            if (i + 22 + commentLen === buf.length) return i;
        }
    }
    return -1;
}

function sanitizeVirtualPath(rawName) {
    if (!rawName || rawName.includes('\x00')) return '';
    const norm = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = [];
    for (const seg of norm.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') return '';
        parts.push(seg);
    }
    return parts.join('/');
}

export function readZipTextEntries(buf, limits = ZIP_LIMITS) {
    const cap = { ...ZIP_LIMITS, ...(limits || {}) };
    if (!Buffer.isBuffer(buf) || buf.length < 22) {
        throw Object.assign(new Error('Invalid or truncated ZIP archive.'), { status: 400 });
    }
    if (buf.length > cap.maxArchiveBytes) {
        throw Object.assign(new Error('ZIP archive exceeds the 25 MB limit.'), { status: 413 });
    }
    const eocdOff = findEocdOffset(buf);
    if (eocdOff < 0) {
        throw Object.assign(new Error('Invalid ZIP archive (missing central directory).'), { status: 400 });
    }

    const diskNum = buf.readUInt16LE(eocdOff + 4);
    const cdDisk = buf.readUInt16LE(eocdOff + 6);
    const totalEntries = buf.readUInt16LE(eocdOff + 10);
    const cdSize = buf.readUInt32LE(eocdOff + 12);
    const cdOffset = buf.readUInt32LE(eocdOff + 16);

    if (diskNum !== 0 || cdDisk !== 0) throw Object.assign(new Error('Multi-part ZIP archives are not supported.'), { status: 400 });
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        throw Object.assign(new Error('ZIP64 archives are not supported.'), { status: 400 });
    }
    if (totalEntries > cap.maxEntries) {
        throw Object.assign(new Error(`ZIP archive contains too many entries (max ${cap.maxEntries}).`), { status: 400 });
    }
    if (cdOffset + cdSize > eocdOff) {
        throw Object.assign(new Error('Corrupt ZIP central directory bounds.'), { status: 400 });
    }

    const files = [];
    const warnings = [];
    let skippedBinaryCount = 0;
    let skippedUnsafePaths = 0;
    let totalOutBytes = 0;
    let cursor = cdOffset;

    for (let i = 0; i < totalEntries; i++) {
        if (cursor + 46 > cdOffset + cdSize) throw Object.assign(new Error('Truncated ZIP central directory entry.'), { status: 400 });
        if (buf.readUInt32LE(cursor) !== SIG_CDFH) throw Object.assign(new Error('Invalid ZIP central directory header.'), { status: 400 });

        const flags = buf.readUInt16LE(cursor + 8);
        const method = buf.readUInt16LE(cursor + 10);
        const compSize = buf.readUInt32LE(cursor + 20);
        const uncompSize = buf.readUInt32LE(cursor + 24);
        const nameLen = buf.readUInt16LE(cursor + 28);
        const extraLen = buf.readUInt16LE(cursor + 30);
        const commentLen = buf.readUInt16LE(cursor + 32);
        const localOff = buf.readUInt32LE(cursor + 42);

        const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
        if (nextCursor > cdOffset + cdSize) throw Object.assign(new Error('Corrupt ZIP entry name bounds.'), { status: 400 });

        const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        cursor = nextCursor;

        if (rawName.endsWith('/') || rawName.endsWith('\\') || IGNORE_ENTRY_RE.test(rawName)) continue;
        const safePath = sanitizeVirtualPath(rawName);
        if (!safePath) { skippedUnsafePaths++; continue; }
        if (!TEXT_ENTRY_RE.test(safePath)) { skippedBinaryCount++; continue; }
        if (files.length >= cap.maxTextFiles) {
            warnings.push(`Stopped after ${cap.maxTextFiles} text files in the ZIP archive.`);
            break;
        }
        if (flags & 0x0001) throw Object.assign(new Error('Password-protected ZIP archives are not supported.'), { status: 400 });
        if (method !== 0 && method !== 8) {
            throw Object.assign(new Error(`Unsupported ZIP compression method (${method}) for "${safePath}".`), { status: 400 });
        }
        if (uncompSize > cap.maxSingleFileBytes || (totalOutBytes + uncompSize) > cap.maxTotalOutBytes) {
            throw Object.assign(new Error('ZIP archive exceeds maximum safe uncompressed size.'), { status: 413 });
        }
        if (uncompSize > 1024 * 1024 && (compSize === 0 || (uncompSize / compSize) > cap.maxRatioOver1MB)) {
            throw Object.assign(new Error('Rejected ZIP entry with suspicious compression ratio.'), { status: 400 });
        }
        if (localOff + 30 > cdOffset || buf.readUInt32LE(localOff) !== SIG_LFH) {
            throw Object.assign(new Error('Invalid ZIP local file header.'), { status: 400 });
        }
        const lfhNameLen = buf.readUInt16LE(localOff + 26);
        const lfhExtraLen = buf.readUInt16LE(localOff + 28);
        const dataStart = localOff + 30 + lfhNameLen + lfhExtraLen;
        const dataEnd = dataStart + compSize;
        if (dataEnd > cdOffset || dataEnd < dataStart) {
            throw Object.assign(new Error('Corrupt ZIP compressed data bounds.'), { status: 400 });
        }

        const compSlice = buf.subarray(dataStart, dataEnd);
        const remainingBudget = Math.min(cap.maxSingleFileBytes, cap.maxTotalOutBytes - totalOutBytes);
        let inflated;
        if (method === 0) {
            if (compSlice.length > remainingBudget) {
                throw Object.assign(new Error('ZIP archive exceeds maximum safe uncompressed size.'), { status: 413 });
            }
            inflated = compSlice;
        } else {
            try {
                inflated = zlib.inflateRawSync(compSlice, { maxOutputLength: remainingBudget });
            } catch (err) {
                if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
                    throw Object.assign(new Error('ZIP archive exceeds maximum safe uncompressed size.'), { status: 413 });
                }
                throw Object.assign(new Error(`Could not decompress "${safePath}" from ZIP archive.`), { status: 400 });
            }
        }
        if (inflated.length > 1024 * 1024 && (compSize === 0 || (inflated.length / compSize) > cap.maxRatioOver1MB)) {
            throw Object.assign(new Error('Rejected ZIP entry with suspicious compression ratio.'), { status: 400 });
        }
        totalOutBytes += inflated.length;
        files.push({ path: safePath, text: inflated.toString('utf8') });
    }

    if (skippedUnsafePaths > 0) {
        warnings.push(`Ignored ${skippedUnsafePaths} archive entr${skippedUnsafePaths === 1 ? 'y' : 'ies'} with unsafe relative paths.`);
    }
    return { files, skippedBinaryCount, warnings };
}
