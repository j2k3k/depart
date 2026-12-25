/**
 * Cross-platform, pure-Node streaming encrypted snapshot backup, verification, and restore.
 *
 * Uses chunked `DPBK03` framing (256 KiB raw chunks, per-chunk deflate + AES-256-GCM with
 * full-header + monotonic frame-index AAD + authenticated EOF frame + memory-hard scrypt
 * N=131072, r=8, p=1), keeping peak memory O(chunkSize) even on multi-gigabyte libraries.
 * Zero shell/tar/openssl dependencies and zero unencrypted temporary archives on disk.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isPathContained, isPidAlive, pidFilePath, readPidFile, renameAtomicSync, safeChmodSync, safeMkdirSync, toPosixUrlPath } from './platform.mjs';

const MAGIC = Buffer.from('DPBK03\n', 'ascii'); // 7 bytes
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN; // 35 bytes (all authenticated via AAD)
const SCRYPT_N = 131_072; // 2^17 (~128 MiB memory-hard cost)
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const KEY_LEN = 32;
const DEFAULT_CHUNK_SIZE = 256 * 1024;
const MAX_FRAME_CIPHER_LEN = 64 * 1024 * 1024;
const MAX_FRAME_PLAIN_LEN = 32 * 1024 * 1024;
const [FRAME_MANIFEST, FRAME_DATA, FRAME_EOF] = [1, 2, 3];

const EXCLUDE_NAMES = new Set([
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
    '.depart.pid.json',
    'sessions.json',
    'pair.json',
    'state.lock',
]);
const EXCLUDE_EXTS = new Set(['.tmp', '.bak', '.log', '.partial']);
const BAD_ARCHIVE = 'Wrong passphrase or corrupted backup archive';

function deriveKey(passphrase, salt) {
    const pass = Buffer.from(String(passphrase || ''), 'utf8');
    if (pass.length < 8) {
        pass.fill(0);
        throw new Error('Passphrase must be at least 8 characters.');
    }
    try {
        return crypto.scryptSync(pass, salt, KEY_LEN, {
            N: SCRYPT_N,
            r: SCRYPT_R,
            p: SCRYPT_P,
            maxmem: SCRYPT_MAXMEM,
        });
    } finally {
        pass.fill(0);
    }
}

function validateRelPath(rel) {
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
        throw new Error('Unsafe archive path');
    }
}

function collectFileMeta(rootDir) {
    const entries = [];
    const walk = (dir) => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const lower = item.name.toLowerCase();
            if (EXCLUDE_NAMES.has(item.name) || [...EXCLUDE_EXTS].some(ext => lower.endsWith(ext))) continue;
            const full = path.join(dir, item.name);
            if (item.isDirectory()) walk(full);
            else if (item.isFile()) {
                const rel = toPosixUrlPath(path.relative(rootDir, full));
                validateRelPath(rel);
                const st = fs.statSync(full);
                entries.push({ fullPath: full, path: rel, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
            }
        }
    };
    walk(rootDir);
    return entries;
}

function writeAllSync(fd, buf) {
    for (let off = 0; off < buf.length;) {
        const n = fs.writeSync(fd, buf, off, buf.length - off);
        if (n <= 0) throw new Error('Short write while writing backup archive');
        off += n;
    }
}

function readExactSync(fd, buf, length, pos) {
    for (let off = 0; off < length;) {
        const n = fs.readSync(fd, buf, off, length - off, pos + off);
        if (n <= 0) throw new Error(BAD_ARCHIVE);
        off += n;
    }
}

function frameIv(baseIv, idx) {
    const iv = Buffer.from(baseIv);
    iv.writeUInt32BE((iv.readUInt32BE(4) ^ (Math.floor(idx / 0x100000000) >>> 0)) >>> 0, 4);
    iv.writeUInt32BE((iv.readUInt32BE(8) ^ (idx >>> 0)) >>> 0, 8);
    return iv;
}

function frameAad(header, idx, frameType) {
    const aad = Buffer.alloc(HEADER_LEN + 9);
    header.copy(aad, 0);
    aad.writeUInt32BE(Math.floor(idx / 0x100000000) >>> 0, HEADER_LEN);
    aad.writeUInt32BE(idx >>> 0, HEADER_LEN + 4);
    aad.writeUInt8(frameType, HEADER_LEN + 8);
    return aad;
}

function writeFrame(fd, header, key, baseIv, idx, frameType, plain) {
    const compressed = zlib.deflateRawSync(plain, { level: 6 });
    try {
        const cipher = crypto.createCipheriv('aes-256-gcm', key, frameIv(baseIv, idx));
        cipher.setAAD(frameAad(header, idx, frameType));
        const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
        const prefix = Buffer.alloc(5 + TAG_LEN);
        prefix.writeUInt32BE(enc.length, 0);
        prefix.writeUInt8(frameType, 4);
        cipher.getAuthTag().copy(prefix, 5);
        writeAllSync(fd, prefix);
        if (enc.length) writeAllSync(fd, enc);
        return prefix.length + enc.length;
    } finally {
        compressed.fill(0);
    }
}

function readFrame(fd, fileSize, pos, header, key, baseIv, idx) {
    const metaBytes = 5 + TAG_LEN;
    if (pos + metaBytes > fileSize) throw new Error(BAD_ARCHIVE);
    const prefix = Buffer.allocUnsafe(metaBytes);
    readExactSync(fd, prefix, metaBytes, pos);
    const cipherLen = prefix.readUInt32BE(0);
    const frameType = prefix.readUInt8(4);
    const dataPos = pos + metaBytes;
    if (cipherLen > MAX_FRAME_CIPHER_LEN || dataPos + cipherLen > fileSize) throw new Error(BAD_ARCHIVE);
    const ciphertext = cipherLen ? Buffer.allocUnsafe(cipherLen) : Buffer.alloc(0);
    if (cipherLen) readExactSync(fd, ciphertext, cipherLen, dataPos);

    let compressed;
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, frameIv(baseIv, idx));
        decipher.setAAD(frameAad(header, idx, frameType));
        decipher.setAuthTag(prefix.subarray(5, metaBytes));
        compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return { frameType, plain: zlib.inflateRawSync(compressed, { maxOutputLength: MAX_FRAME_PLAIN_LEN }), nextPos: dataPos + cipherLen };
    } catch {
        throw new Error(BAD_ARCHIVE);
    } finally {
        compressed?.fill(0);
    }
}

function streamArchive(archivePath, passphrase, handlers = null, prederivedKey = null) {
    const fd = fs.openSync(archivePath, 'r');
    let ownedKey = null;
    try {
        const st = fs.fstatSync(fd);
        if (st.size < MAGIC.length) throw new Error('Not a valid Depart encrypted backup archive');
        const header = Buffer.allocUnsafe(HEADER_LEN);
        if (st.size < HEADER_LEN) {
            const head = Buffer.allocUnsafe(MAGIC.length);
            readExactSync(fd, head, MAGIC.length, 0);
            throw new Error(head.equals(MAGIC) ? BAD_ARCHIVE : 'Not a valid Depart encrypted backup archive');
        }
        readExactSync(fd, header, HEADER_LEN, 0);
        if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
            throw new Error('Not a valid Depart encrypted backup archive');
        }
        const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
        const baseIv = header.subarray(MAGIC.length + SALT_LEN, HEADER_LEN);
        const key = prederivedKey || (ownedKey = deriveKey(passphrase, salt));

        let pos = HEADER_LEN;
        let idx = 0;
        const mFrame = readFrame(fd, st.size, pos, header, key, baseIv, idx++);
        pos = mFrame.nextPos;
        let manifest;
        try {
            if (mFrame.frameType !== FRAME_MANIFEST) throw new Error(BAD_ARCHIVE);
            manifest = JSON.parse(mFrame.plain.toString('utf8'));
        } catch {
            throw new Error(BAD_ARCHIVE);
        } finally {
            mFrame.plain.fill(0);
        }
        if (!manifest || manifest.version !== 3 || !Array.isArray(manifest.files)) throw new Error(BAD_ARCHIVE);

        let expectedBytes = 0;
        const seenPaths = new Set();
        const files = manifest.files.map((item) => {
            const rel = String(item?.path || '');
            const size = Number(item?.size);
            if (!rel || !Number.isInteger(size) || size < 0) throw new Error(BAD_ARCHIVE);
            validateRelPath(rel);
            const normKey = rel.toLowerCase();
            if (seenPaths.has(normKey)) throw new Error(BAD_ARCHIVE);
            seenPaths.add(normKey);
            expectedBytes += size;
            return { path: rel, size, mtimeMs: Number(item.mtimeMs) || 0 };
        });

        let fileIdx = 0;
        let remaining = 0;
        let opened = false;
        const flushZeroByteFiles = () => {
            while (fileIdx < files.length && !opened && files[fileIdx].size === 0) {
                handlers?.onFileOpen?.(files[fileIdx]);
                handlers?.onFileClose?.(files[fileIdx]);
                fileIdx++;
            }
        };
        flushZeroByteFiles();

        let dataFrames = 0;
        let receivedBytes = 0;
        let eofSeen = false;
        try {
            while (pos < st.size) {
                const frame = readFrame(fd, st.size, pos, header, key, baseIv, idx++);
                pos = frame.nextPos;
                try {
                    if (frame.frameType === FRAME_DATA) {
                        dataFrames++;
                        for (let off = 0; off < frame.plain.length;) {
                            if (fileIdx >= files.length) throw new Error(BAD_ARCHIVE);
                            if (!opened) {
                                handlers?.onFileOpen?.(files[fileIdx]);
                                remaining = files[fileIdx].size;
                                opened = true;
                            }
                            const take = Math.min(remaining, frame.plain.length - off);
                            handlers?.onFileChunk?.(files[fileIdx], frame.plain.subarray(off, off + take));
                            off += take;
                            remaining -= take;
                            receivedBytes += take;
                            if (remaining === 0) {
                                handlers?.onFileClose?.(files[fileIdx]);
                                opened = false;
                                fileIdx++;
                                flushZeroByteFiles();
                            }
                        }
                    } else if (frame.frameType === FRAME_EOF) {
                        let eof;
                        try { eof = JSON.parse(frame.plain.toString('utf8')); } catch { throw new Error(BAD_ARCHIVE); }
                        if (!eof || eof.totalFiles !== files.length || eof.totalBytes !== expectedBytes || eof.dataFrames !== dataFrames) {
                            throw new Error(BAD_ARCHIVE);
                        }
                        eofSeen = true;
                        break;
                    } else {
                        throw new Error(BAD_ARCHIVE);
                    }
                } finally {
                    frame.plain.fill(0);
                }
            }
        } finally {
            if (opened) { try { handlers?.onAbort?.(); } catch { /* ignore */ } }
        }

        if (!eofSeen || pos !== st.size || fileIdx !== files.length || receivedBytes !== expectedBytes) {
            throw new Error(BAD_ARCHIVE);
        }
        return { manifest, fileCount: files.length, totalBytes: expectedBytes };
    } finally {
        ownedKey?.fill(0);
        fs.closeSync(fd);
    }
}

/** Creates a verified streaming AES-256-GCM encrypted (`DPBK03`) backup of `dataDir`. */
export function createEncryptedBackup({ dataDir, destDir, outFile = '', passphrase, chunkSize = DEFAULT_CHUNK_SIZE, _onAfterMeta = null }) {
    if (!dataDir || !fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
        throw new Error(`Source data directory not found: ${dataDir}`);
    }
    const effChunk = Math.max(4096, Math.min(16 * 1024 * 1024, Math.trunc(Number(chunkSize) || DEFAULT_CHUNK_SIZE)));
    const entries = collectFileMeta(dataDir);
    if (typeof _onAfterMeta === 'function') _onAfterMeta();
    const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);

    const salt = crypto.randomBytes(SALT_LEN);
    const baseIv = crypto.randomBytes(IV_LEN);
    const header = Buffer.concat([MAGIC, salt, baseIv]);
    const key = deriveKey(passphrase, salt);

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
    let targetFile = outFile;
    if (!targetFile) {
        safeMkdirSync(destDir, { mode: 0o700 });
        const baseName = `depart-backup-${stamp}`;
        targetFile = path.join(destDir, `${baseName}.departbak`);
        if (fs.existsSync(targetFile)) {
            let suffix = 2;
            while (suffix <= 1000 && fs.existsSync(path.join(destDir, `${baseName}-${suffix}.departbak`))) {
                suffix++;
            }
            targetFile = suffix <= 1000
                ? path.join(destDir, `${baseName}-${suffix}.departbak`)
                : path.join(destDir, `${baseName}-${crypto.randomBytes(4).toString('hex')}.departbak`);
        }
    }
    safeMkdirSync(path.dirname(targetFile), { mode: 0o700 });
    const partial = `${targetFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.partial`;

    const chunkBuf = Buffer.allocUnsafe(effChunk);
    let outFd = -1;
    let archiveBytes = 0;
    try {
        outFd = fs.openSync(partial, 'w', 0o600);
        writeAllSync(outFd, header);
        archiveBytes += header.length;

        let idx = 0;
        const writeJsonFrame = (type, obj) => {
            const buf = Buffer.from(JSON.stringify(obj), 'utf8');
            try { archiveBytes += writeFrame(outFd, header, key, baseIv, idx++, type, buf); }
            finally { buf.fill(0); }
        };

        writeJsonFrame(FRAME_MANIFEST, {
            version: 3,
            createdAt: new Date().toISOString(),
            files: entries.map(({ path: rel, size, mtimeMs }) => ({ path: rel, size, mtimeMs })),
        });

        let buffered = 0;
        let dataFrames = 0;
        const flush = () => {
            if (buffered <= 0) return;
            archiveBytes += writeFrame(outFd, header, key, baseIv, idx++, FRAME_DATA, chunkBuf.subarray(0, buffered));
            dataFrames++;
            buffered = 0;
        };

        for (const entry of entries) {
            if (entry.size === 0) {
                const stAfter = fs.statSync(entry.fullPath);
                if (stAfter.size !== 0 || Math.trunc(stAfter.mtimeMs) !== entry.mtimeMs) {
                    throw new Error(`Source file changed while reading: ${entry.path}`);
                }
                continue;
            }
            const inFd = fs.openSync(entry.fullPath, 'r');
            try {
                const stOpen = fs.fstatSync(inFd);
                if (stOpen.size !== entry.size) {
                    throw new Error(`Source file changed while reading: ${entry.path}`);
                }
                for (let filePos = 0, rem = entry.size; rem > 0;) {
                    const n = fs.readSync(inFd, chunkBuf, buffered, Math.min(rem, effChunk - buffered), filePos);
                    if (n <= 0) throw new Error(`Source file shrank while reading: ${entry.path}`);
                    buffered += n;
                    filePos += n;
                    rem -= n;
                    if (buffered === effChunk) flush();
                }
                const stAfter = fs.fstatSync(inFd);
                if (stAfter.size !== entry.size || Math.trunc(stAfter.mtimeMs) !== entry.mtimeMs) {
                    throw new Error(`Source file changed while reading: ${entry.path}`);
                }
            } finally {
                fs.closeSync(inFd);
            }
        }
        flush();
        writeJsonFrame(FRAME_EOF, { totalFiles: entries.length, totalBytes, dataFrames });

        fs.fsyncSync(outFd);
        fs.closeSync(outFd);
        outFd = -1;
        safeChmodSync(partial, 0o600);

        // Self-verify written archive reusing the derived key (no redundant scrypt)
        const verified = streamArchive(partial, passphrase, null, key);
        if (verified.fileCount !== entries.length || verified.totalBytes !== totalBytes) {
            throw new Error('Backup self-verification count mismatch');
        }
        renameAtomicSync(partial, targetFile);
        return { archivePath: targetFile, fileCount: entries.length, totalBytes, archiveBytes };
    } catch (err) {
        if (outFd >= 0) { try { fs.closeSync(outFd); } catch { /* ignore */ } }
        try { fs.unlinkSync(partial); } catch { /* ignore */ }
        throw err;
    } finally {
        key.fill(0);
        chunkBuf.fill(0);
    }
}

/** Verifies passphrase and cryptographic integrity without writing any files to disk. */
export function verifyEncryptedBackup({ archivePath, passphrase }) {
    if (!archivePath || !fs.existsSync(archivePath)) throw new Error(`Backup archive not found: ${archivePath}`);
    const { manifest, fileCount, totalBytes } = streamArchive(archivePath, passphrase);
    return { ok: true, createdAt: manifest.createdAt, fileCount, totalBytes };
}

function applyMtimeSync(filePath, mtimeMs) {
    if (!(mtimeMs > 0)) return;
    try {
        const mtime = new Date(mtimeMs);
        fs.utimesSync(filePath, mtime, mtime);
    } catch { /* ignore unsupported filesystem */ }
}

function moveOrCopyFileSync(src, dst, mtimeMs) {
    try {
        renameAtomicSync(src, dst);
    } catch (err) {
        if (err?.code !== 'EXDEV') throw err;
        const tmp = `${dst}.${process.pid}.restore.tmp`;
        fs.copyFileSync(src, tmp);
        safeChmodSync(tmp, 0o600);
        applyMtimeSync(tmp, mtimeMs);
        renameAtomicSync(tmp, dst);
        try { fs.unlinkSync(src); } catch { /* ignore */ }
    }
}

function pruneStaleEntries(rootDir, keepFiles, skipName) {
    const walk = (dir) => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
            if (dir === rootDir && item.name === skipName) continue;
            const full = path.join(dir, item.name);
            if (item.isDirectory()) {
                walk(full);
                if (fs.readdirSync(full).length === 0) {
                    try { fs.rmdirSync(full); } catch { /* ignore */ }
                }
            } else if (!keepFiles.has(full)) {
                fs.rmSync(full, { force: true });
            }
        }
    };
    walk(rootDir);
}

function ensureSafeRestoreDir(resolvedDest, destReal, targetDir) {
    const rel = path.relative(resolvedDest, targetDir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Refusing to restore outside destination directory: ${targetDir}`);
    }
    let cur = resolvedDest;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, seg);
        let lst = null;
        try { lst = fs.lstatSync(cur); } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
        if (lst) {
            if (!lst.isDirectory()) {
                throw new Error(`Refusing to restore through non-directory or symlink: ${cur}`);
            }
            const realCur = fs.realpathSync(cur);
            if (!isPathContained(destReal, realCur)) {
                throw new Error(`Refusing to restore through symlink escaping destination: ${cur}`);
            }
        } else {
            fs.mkdirSync(cur, { mode: 0o700 });
            safeChmodSync(cur, 0o700);
        }
    }
}

/** Decrypts and restores an archive in a single streaming pass via an atomic staging folder. */
export function restoreEncryptedBackup({ archivePath, destDir, passphrase, force = false }) {
    if (!archivePath || !fs.existsSync(archivePath)) throw new Error(`Backup archive not found: ${archivePath}`);
    if (!destDir) throw new Error('Specify a destination directory for restore.');
    const resolvedDest = path.resolve(destDir);
    try {
        const destLst = fs.lstatSync(resolvedDest);
        if (!destLst.isDirectory()) {
            throw new Error(`Refusing to restore into symlink or non-directory: ${destDir}`);
        }
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    const livePidInfo = readPidFile(pidFilePath(resolvedDest));
    if (livePidInfo && isPidAlive(livePidInfo.pid)) {
        throw new Error(
            `Refusing to restore into ${destDir}: Depart appears to be running (PID ${livePidInfo.pid}). Stop Depart first ("node bin/depart.mjs stop") before restoring.`,
        );
    }
    if (fs.existsSync(resolvedDest) && fs.readdirSync(resolvedDest).length > 0 && !force) {
        throw new Error(`Refusing to restore into non-empty directory: ${destDir} (pass --force to overwrite).`);
    }

    const parentDir = path.dirname(resolvedDest);
    const stageToken = `.depart-restore-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    let stageDir = '';
    let stageInDest = false;
    if (parentDir !== resolvedDest) {
        try {
            safeMkdirSync(parentDir, { mode: 0o700 });
            const candidate = path.join(parentDir, stageToken);
            safeMkdirSync(candidate, { mode: 0o700 });
            stageDir = candidate;
        } catch (err) {
            if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(err?.code)) throw err;
        }
    }
    if (!stageDir) {
        safeMkdirSync(resolvedDest, { mode: 0o700 });
        stageDir = path.join(resolvedDest, stageToken);
        safeMkdirSync(stageDir, { mode: 0o700 });
        stageInDest = true;
    }

    let curFd = -1;
    let curTarget = '';
    let curMtimeMs = 0;
    const stagedFiles = [];
    try {
        const res = streamArchive(archivePath, passphrase, {
            onFileOpen(file) {
                const finalTarget = path.join(resolvedDest, ...file.path.split('/'));
                if (!isPathContained(resolvedDest, finalTarget)) {
                    throw new Error(`Refusing to write outside destination directory: ${file.path}`);
                }
                const stagedTarget = path.join(stageDir, ...file.path.split('/'));
                safeMkdirSync(path.dirname(stagedTarget), { mode: 0o700 });
                curTarget = stagedTarget;
                curMtimeMs = file.mtimeMs || 0;
                curFd = fs.openSync(stagedTarget, 'w', 0o600);
                stagedFiles.push({ stagedTarget, finalTarget, mtimeMs: curMtimeMs });
            },
            onFileChunk(_file, slice) {
                writeAllSync(curFd, slice);
            },
            onFileClose() {
                if (curFd >= 0) {
                    fs.fsyncSync(curFd);
                    fs.closeSync(curFd);
                    curFd = -1;
                    safeChmodSync(curTarget, 0o600);
                    applyMtimeSync(curTarget, curMtimeMs);
                    curTarget = '';
                    curMtimeMs = 0;
                }
            },
            onAbort() {
                if (curFd >= 0) { try { fs.closeSync(curFd); } catch { /* ignore */ } curFd = -1; curTarget = ''; curMtimeMs = 0; }
            },
        });

        // Archive authenticated through EOF — now commit atomically into resolvedDest.
        let swapped = false;
        if (!stageInDest) {
            if (!fs.existsSync(resolvedDest)) {
                try {
                    fs.renameSync(stageDir, resolvedDest);
                    swapped = true;
                } catch (err) {
                    if (err?.code !== 'EXDEV') throw err;
                }
            } else {
                const oldDir = path.join(parentDir, `.depart-restore-old-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
                let movedOld = false;
                try {
                    fs.renameSync(resolvedDest, oldDir);
                    movedOld = true;
                    fs.renameSync(stageDir, resolvedDest);
                    swapped = true;
                } catch (err) {
                    if (movedOld) {
                        try {
                            renameAtomicSync(oldDir, resolvedDest);
                        } catch (rollbackErr) {
                            throw new Error(
                                `Restore swap failed (${err?.message || err}) and rollback of previous data directory failed (${rollbackErr?.message || rollbackErr}). Your original data is preserved at: ${oldDir}`,
                                { cause: rollbackErr },
                            );
                        }
                    }
                    if (!['EXDEV', 'EBUSY', 'EACCES', 'EPERM', 'EROFS'].includes(err?.code)) throw err;
                } finally {
                    if (swapped && movedOld) {
                        try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch { /* ignore */ }
                    }
                }
            }
        }
        if (!swapped) {
            safeMkdirSync(resolvedDest, { mode: 0o700 });
            const destLst = fs.lstatSync(resolvedDest);
            if (!destLst.isDirectory()) {
                throw new Error(`Refusing to restore into symlink or non-directory: ${destDir}`);
            }
            const destReal = fs.realpathSync(resolvedDest);
            const keepFiles = new Set();
            for (const { stagedTarget, finalTarget, mtimeMs } of stagedFiles) {
                ensureSafeRestoreDir(resolvedDest, destReal, path.dirname(finalTarget));
                try {
                    const targetLst = fs.lstatSync(finalTarget);
                    if (!targetLst.isFile()) {
                        throw new Error(`Refusing to overwrite symlink or non-file during restore: ${finalTarget}`);
                    }
                } catch (err) {
                    if (err?.code !== 'ENOENT') throw err;
                }
                moveOrCopyFileSync(stagedTarget, finalTarget, mtimeMs);
                keepFiles.add(finalTarget);
            }
            if (force) pruneStaleEntries(resolvedDest, keepFiles, stageInDest ? stageToken : '');
        }
        return { ok: true, destDir, fileCount: res.fileCount, totalBytes: res.totalBytes };
    } finally {
        if (curFd >= 0) { try { fs.closeSync(curFd); } catch { /* ignore */ } }
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}
