/**
 * Unified atomic multi-file commit primitive for Depart.
 *
 * Replaces separate `.depart-move-*` and `.depart-keep-*` crash-recovery journals with one
 * transactional primitive supporting `write`, `replace` (CAS), `move` (including case-only
 * renames on case-insensitive filesystems), and `delete` operations anchored on a single
 * atomic commit marker.
 *
 * Guarantees:
 *  - All paths strictly realpath-contained under `userRoot` (including before creating parents).
 *  - Source SHA-256 digests and sizes recorded in `plan.json` BEFORE moving/copying so non-hardlink
 *    filesystems (exFAT/FUSE) roll back cleanly.
 *  - Startup `recoverCommits(userRoot)` reconciles any interrupted `.depart-tx-*` directories.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isPathContained, linkOrCopyFileSync, renameAtomicSync, safeMkdirSync } from './platform.mjs';

const TX_PREFIX = '.depart-tx-';
const TX_DIR_RE = /^\.depart-tx-[a-f0-9]{32}$/;

const lstatSafe = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const fileId = (st) => `${st.dev}/${st.ino}`;
const sha256Bytes = (data) => createHash('sha256').update(data).digest('hex');

function sha256File(file) {
    try {
        return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
        return '';
    }
}

function hasExactEntryName(file) {
    const dir = path.dirname(file);
    try {
        return fs.existsSync(dir) && fs.readdirSync(dir).includes(path.basename(file));
    } catch {
        return false;
    }
}

function assertAncestorContained(root, realRoot, dirPath) {
    let cur = dirPath;
    while (!fs.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) throw new Error('Invalid commit destination');
        cur = parent;
    }
    if (!isPathContained(root, cur, { allowEqual: true })) throw new Error('Invalid commit destination');
    const realCur = fs.realpathSync(cur);
    if (!isPathContained(realRoot, realCur, { allowEqual: true })) throw new Error('Invalid commit destination');
}

function resolveSafePath(root, relative, { createParent = false } = {}) {
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) {
        throw new Error('Invalid commit destination');
    }
    const file = path.resolve(root, relative);
    if (!isPathContained(root, file)) throw new Error('Invalid commit destination');
    const realRoot = fs.realpathSync(root);
    const parent = path.dirname(file);
    assertAncestorContained(root, realRoot, parent);
    if (createParent && !fs.existsSync(parent)) {
        safeMkdirSync(parent, { mode: 0o700 });
    }
    if (fs.existsSync(parent)) {
        const realParent = fs.realpathSync(parent);
        if (!isPathContained(realRoot, realParent, { allowEqual: true })) {
            throw new Error('Invalid commit destination');
        }
    }
    const existing = lstatSafe(file);
    if (existing && !existing.isFile()) throw new Error('Unexpected file type');
    return file;
}

function matchesRecord(file, record) {
    const st = lstatSafe(file);
    if (!st?.isFile()) return false;
    if (record.id && fileId(st) === record.id) return true;
    if (record.tempPath) {
        const tst = lstatSafe(record.tempPath);
        if (tst?.isFile() && tst.dev === st.dev && tst.ino === st.ino) return true;
    }
    if (record.sha256 && Number(st.size) === record.size) {
        return sha256File(file) === record.sha256;
    }
    return false;
}

function isPlanCommitted(root, txDir, plan) {
    const marker = plan.entries[plan.markerIndex];
    if (!marker) throw new Error('Invalid commit plan');
    if (marker.op === 'write' || marker.op === 'replace') {
        const target = resolveSafePath(root, marker.to);
        const tempPath = path.join(txDir, 'new-' + plan.markerIndex);
        return matchesRecord(target, { tempPath, sha256: marker.sha256, size: marker.size });
    }
    if (marker.op === 'move') {
        if (marker.caseOnly) return hasExactEntryName(resolveSafePath(root, marker.to));
        return !matchesRecord(resolveSafePath(root, marker.from), marker);
    }
    if (marker.op === 'delete') {
        return !matchesRecord(resolveSafePath(root, marker.from), marker);
    }
    throw new Error('Invalid commit plan');
}

function reconcileTx(root, txDir) {
    const planPath = path.join(txDir, 'plan.json');
    if (lstatSafe(planPath)?.isFile()) {
        const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
        if (!Array.isArray(plan?.entries) || !Number.isInteger(plan.markerIndex)
            || plan.markerIndex < 0 || plan.markerIndex >= plan.entries.length) {
            throw new Error('Invalid commit plan');
        }
        const committed = isPlanCommitted(root, txDir, plan);
        if (committed) {
            for (let i = 0; i < plan.entries.length; i++) {
                if (i === plan.markerIndex) continue;
                const entry = plan.entries[i];
                if (entry.op === 'move') {
                    const src = resolveSafePath(root, entry.from);
                    const dest = resolveSafePath(root, entry.to);
                    if (entry.caseOnly) {
                        if (src !== dest && hasExactEntryName(src) && !hasExactEntryName(dest)) {
                            renameAtomicSync(src, dest);
                        }
                    } else if (matchesRecord(src, entry)) {
                        fs.unlinkSync(src);
                    }
                } else if (entry.op === 'delete') {
                    const src = resolveSafePath(root, entry.from);
                    if (matchesRecord(src, entry)) fs.unlinkSync(src);
                }
            }
        } else {
            for (let i = plan.entries.length - 1; i >= 0; i--) {
                const entry = plan.entries[i];
                if (entry.op === 'write') {
                    const dest = resolveSafePath(root, entry.to);
                    const tempPath = path.join(txDir, 'new-' + i);
                    if (matchesRecord(dest, { tempPath, sha256: entry.sha256, size: entry.size })) {
                        fs.unlinkSync(dest);
                    }
                } else if (entry.op === 'replace') {
                    const dest = resolveSafePath(root, entry.to);
                    const tempPath = path.join(txDir, 'new-' + i);
                    const backupPath = path.join(txDir, 'old-' + i);
                    if (matchesRecord(dest, { tempPath, sha256: entry.sha256, size: entry.size }) && lstatSafe(backupPath)?.isFile()) {
                        renameAtomicSync(backupPath, dest);
                    }
                } else if (entry.op === 'move' && !entry.caseOnly) {
                    const dest = resolveSafePath(root, entry.to);
                    if (matchesRecord(dest, entry)) fs.unlinkSync(dest);
                }
            }
        }
        // After this point a second crash can only leave disposable staged files.
        fs.unlinkSync(planPath);
    }
    fs.rmSync(txDir, { recursive: true, force: true });
}

/**
 * Reconciles any interrupted `.depart-tx-*` commit journals under `userRoot`.
 */
export function recoverCommits(userRoot, { log = null } = {}) {
    const root = path.resolve(userRoot);
    if (!fs.existsSync(root)) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && TX_DIR_RE.test(entry.name)) {
            try {
                reconcileTx(root, path.join(root, entry.name));
            } catch (err) {
                const msg = `[commit-files] Failed to recover transaction ${entry.name}: ${err?.message || err}`;
                if (typeof log === 'function') log(msg);
                else console.warn(msg);
            }
        }
    }
}

/**
 * Executes an atomic multi-file commit anchored on `markerIndex`.
 *
 * Supported ops:
 *  - `{ op: 'write', to, data }` (exclusive new file; never overwrites)
 *  - `{ op: 'replace', to, data, expectedSha256, conflictError? }` (CAS replace with backup)
 *  - `{ op: 'move', from, to }` (hardlink-or-copy + unlink, with case-only rename support)
 *  - `{ op: 'delete', from }` (unlink)
 */
export function commitFiles(userRoot, ops, {
    markerIndex = undefined,
    validateMarker = null,
    onDeferredCleanup = null,
} = {}) {
    if (!Array.isArray(ops) || !ops.length) return;
    const root = path.resolve(userRoot);
    safeMkdirSync(root, { mode: 0o700 });

    const hasWrites = ops.some(o => o.op === 'write' || o.op === 'replace');
    const resolvedMarker = markerIndex ?? (hasWrites ? ops.length - 1 : 0);
    if (!Number.isInteger(resolvedMarker) || resolvedMarker < 0 || resolvedMarker >= ops.length) {
        throw new Error('Invalid commit marker');
    }
    if (validateMarker && !validateMarker(ops[resolvedMarker])) {
        throw new Error('Invalid commit plan');
    }

    // Prepare & validate every operation before modifying any destination file.
    const prepared = ops.map((op) => {
        if (op.op === 'write' || op.op === 'replace') {
            const relTo = path.relative(root, path.resolve(op.to));
            const dest = resolveSafePath(root, relTo, { createParent: true });
            if (op.op === 'write' && lstatSafe(dest)) {
                throw Object.assign(new Error('Destination file already exists'), { code: 'EEXIST' });
            }
            const bytes = Buffer.isBuffer(op.data) ? op.data : Buffer.from(String(op.data ?? ''), 'utf8');
            return {
                op: op.op,
                to: relTo,
                absTo: dest,
                bytes,
                size: bytes.length,
                sha256: sha256Bytes(bytes),
                expectedSha256: op.expectedSha256 || '',
                conflictError: op.conflictError || 'File changed before commit',
            };
        }
        if (op.op === 'move' || op.op === 'delete') {
            const relFrom = path.relative(root, path.resolve(op.from));
            const absFrom = resolveSafePath(root, relFrom);
            const srcStat = lstatSafe(absFrom);
            if (!srcStat?.isFile()) throw new Error('Source file missing');
            const id = fileId(srcStat);
            let relTo = null;
            let absTo = null;
            let caseOnly = false;
            if (op.op === 'move') {
                relTo = path.relative(root, path.resolve(op.to));
                absTo = resolveSafePath(root, relTo, { createParent: true });
                const destStat = lstatSafe(absTo);
                caseOnly = Boolean(
                    destStat?.isFile()
                    && fileId(destStat) === id
                    && absFrom.toLowerCase() === absTo.toLowerCase()
                    && absFrom !== absTo,
                );
                if (destStat && !caseOnly) throw new Error('Story or voice destination changed');
            }
            return {
                op: op.op,
                from: relFrom,
                absFrom,
                to: relTo,
                absTo,
                id,
                size: Number(srcStat.size),
                sha256: caseOnly ? '' : sha256File(absFrom),
                caseOnly,
            };
        }
        throw new Error(`Unsupported commit operation: ${op?.op}`);
    });

    // Zero-journal fast paths for pure single-file or pure case-only moves/deletes.
    if (!hasWrites) {
        if (prepared.every(p => p.op === 'move' && p.caseOnly)) {
            for (const p of prepared) {
                if (p.absFrom !== p.absTo) renameAtomicSync(p.absFrom, p.absTo);
            }
            return;
        }
        if (prepared.length === 1) {
            const [only] = prepared;
            if (only.op === 'delete') {
                fs.unlinkSync(only.absFrom);
                return;
            }
            if (only.op === 'move') {
                linkOrCopyFileSync(only.absFrom, only.absTo);
                try {
                    fs.unlinkSync(only.absFrom);
                } catch (err) {
                    if (matchesRecord(only.absTo, only)) {
                        try { fs.unlinkSync(only.absTo); } catch { /* best-effort rollback */ }
                    }
                    throw err;
                }
                return;
            }
        }
    }

    const txDir = path.join(root, TX_PREFIX + randomBytes(16).toString('hex'));
    safeMkdirSync(txDir, { mode: 0o700 });
    const writeStaged = (name, bytes) => fs.writeFileSync(path.join(txDir, name), bytes, { flag: 'wx', mode: 0o600, flush: true });

    let committed = false;
    try {
        const planEntries = prepared.map((p, i) => {
            if (p.op === 'write' || p.op === 'replace') {
                writeStaged('new-' + i, p.bytes);
                return { op: p.op, to: p.to, size: p.size, sha256: p.sha256 };
            }
            return {
                op: p.op,
                from: p.from,
                ...(p.to ? { to: p.to } : {}),
                id: p.id,
                size: p.size,
                sha256: p.sha256,
                caseOnly: p.caseOnly,
            };
        });
        writeStaged('plan.pending', JSON.stringify({ version: 1, markerIndex: resolvedMarker, entries: planEntries }));
        renameAtomicSync(path.join(txDir, 'plan.pending'), path.join(txDir, 'plan.json'));

        const applyWriteOrReplace = (i, p) => {
            const temp = path.join(txDir, 'new-' + i);
            if (p.op === 'replace') {
                const cur = lstatSafe(p.absTo);
                if (!cur?.isFile() || sha256File(p.absTo) !== p.expectedSha256) {
                    throw new Error(p.conflictError);
                }
                linkOrCopyFileSync(p.absTo, path.join(txDir, 'old-' + i));
                const swap = path.join(txDir, 'swap-' + i);
                linkOrCopyFileSync(temp, swap);
                renameAtomicSync(swap, p.absTo);
            } else {
                linkOrCopyFileSync(temp, p.absTo);
            }
        };

        // Phase 1: pre-commit installation of all destinations.
        for (let i = 0; i < prepared.length; i++) {
            const p = prepared[i];
            if (p.op === 'write' || p.op === 'replace') {
                if (i === resolvedMarker) continue;
                applyWriteOrReplace(i, p);
            } else if (p.op === 'move' && !p.caseOnly) {
                linkOrCopyFileSync(p.absFrom, p.absTo);
            }
        }

        // Phase 2: execute the atomic commit marker.
        const marker = prepared[resolvedMarker];
        if (marker.op === 'write' || marker.op === 'replace') {
            applyWriteOrReplace(resolvedMarker, marker);
        } else if (marker.op === 'move') {
            if (marker.caseOnly) {
                if (marker.absFrom !== marker.absTo) renameAtomicSync(marker.absFrom, marker.absTo);
            } else {
                fs.unlinkSync(marker.absFrom);
            }
        } else if (marker.op === 'delete') {
            fs.unlinkSync(marker.absFrom);
        }
        committed = true;
    } catch (error) {
        reconcileTx(root, txDir);
        throw error;
    }

    // Phase 3: post-commit cleanup. Never roll back once the commit marker succeeded;
    // if secondary cleanup fails (e.g. transiently locked file), leave plan.json for startup recovery.
    try {
        reconcileTx(root, txDir);
    } catch (error) {
        if (committed && onDeferredCleanup) {
            onDeferredCleanup(error);
            return;
        }
        throw error;
    }
}
