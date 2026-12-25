/**
 * Shared per-user data directory manager & safe deletion helper for Depart and Gate CLI.
 * Single source of truth for handle validation, symlink confinement, caching, and removal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeMkdirSync } from './platform.mjs';
import { isPathUnderParent, isRealPathUnderParent } from './util.mjs';
import { isValidHandle } from './gate/password.mjs';

function buildUserDirectories(dataRoot, userHandle = 'default-user') {
    const clean = String(userHandle || '').trim();
    if (!isValidHandle(clean)) {
        throw new Error(`Invalid user handle: ${userHandle}`);
    }
    const root = path.join(dataRoot, clean);
    if (!isPathUnderParent(dataRoot, root)) {
        throw new Error(`Unsafe user handle path: ${userHandle}`);
    }
    try {
        const lst = fs.lstatSync(root);
        if (!lst.isDirectory()) {
            throw new Error(`Refusing to use symlink or non-directory user folder: ${userHandle}`);
        }
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    return {
        handle: clean,
        root,
        chats: path.join(root, 'chats'),
        worlds: path.join(root, 'worlds'),
        characters: path.join(root, 'characters'),
        userImages: path.join(root, 'user', 'images'),
        backups: path.join(root, 'backups'),
    };
}

/**
 * Symlink-safe removal of a retired account's data directory under `dataRoot`.
 * Shared by live `/api/_admin/gate/user-remove` and offline Gate CLI `user remove --delete-data`.
 *
 * Returns `{ deleted: boolean, existed: boolean, error: string | null }`.
 */
export function deleteUserDataDir(dataRoot, handle) {
    const clean = String(handle || '').trim();
    if (!dataRoot || !isValidHandle(clean)) {
        return { deleted: false, existed: false, error: `Invalid user handle "${clean}".` };
    }
    const targetDir = path.join(dataRoot, clean);
    if (!isPathUnderParent(dataRoot, targetDir)) {
        return { deleted: false, existed: false, error: 'Refusing to delete path outside dataRoot.' };
    }
    let lst;
    try {
        lst = fs.lstatSync(targetDir);
    } catch (err) {
        if (err?.code === 'ENOENT') return { deleted: false, existed: false, error: null };
        return { deleted: false, existed: false, error: err?.message || 'Could not inspect user data directory.' };
    }
    if (!lst.isDirectory() || !isRealPathUnderParent(dataRoot, targetDir)) {
        return { deleted: false, existed: true, error: `Refusing to delete symlink or non-directory user folder "${clean}".` };
    }
    try {
        fs.rmSync(targetDir, { recursive: true, force: true });
        return { deleted: true, existed: true, error: null };
    } catch (err) {
        if (err?.code === 'ENOENT') return { deleted: false, existed: false, error: null };
        return { deleted: false, existed: true, error: err?.message || 'Could not delete user data directory.' };
    }
}

export function createUserDirManager({ dataRoot, defaultHandle = 'default-user' } = {}) {
    if (!dataRoot) throw new Error('dataRoot is required');
    const cleanDefault = String(defaultHandle || 'default-user').trim();
    const cache = new Map();

    function dirsForHandle(handle, { ensure = false } = {}) {
        const clean = String(handle || '').trim();
        if (!isValidHandle(clean)) return null;
        let entry = cache.get(clean);
        if (!entry) {
            let dirs;
            try {
                dirs = buildUserDirectories(dataRoot, clean);
            } catch {
                return null;
            }
            entry = { dirs, ensured: false };
            cache.set(clean, entry);
        } else if (!entry.ensured) {
            try {
                const lst = fs.lstatSync(entry.dirs.root);
                if (!lst.isDirectory()) return null;
            } catch (err) {
                if (err?.code !== 'ENOENT') return null;
            }
        }
        if (ensure && !entry.ensured) {
            for (const d of [
                entry.dirs.root,
                entry.dirs.chats,
                entry.dirs.worlds,
                entry.dirs.characters,
                entry.dirs.userImages,
                entry.dirs.backups,
            ]) {
                safeMkdirSync(d, { mode: 0o700 });
            }
            entry.ensured = true;
        }
        return entry.dirs;
    }

    const defaultDirs = dirsForHandle(cleanDefault);
    if (!defaultDirs) throw new Error(`Invalid userHandle "${defaultHandle}"`);

    function listAllUserDirs() {
        const out = [];
        const seen = new Set();
        try {
            if (fs.existsSync(dataRoot)) {
                for (const ent of fs.readdirSync(dataRoot, { withFileTypes: true })) {
                    if (!isValidHandle(ent.name)) continue;
                    const full = path.join(dataRoot, ent.name);
                    try {
                        const lst = fs.lstatSync(full);
                        if (!lst.isDirectory()) continue;
                    } catch { continue; }
                    const d = dirsForHandle(ent.name);
                    if (d && !seen.has(d.root)) {
                        seen.add(d.root);
                        out.push(d);
                    }
                }
            }
        } catch { /* ignore */ }
        if (!seen.has(defaultDirs.root)) out.push(defaultDirs);
        return out;
    }

    function evict(handle) {
        const clean = String(handle || '').trim();
        if (clean) cache.delete(clean);
    }

    function userRoot(handle) {
        const clean = String(handle || '').trim();
        return isValidHandle(clean) ? path.join(dataRoot, clean) : '';
    }

    return {
        dataRoot,
        defaultHandle: cleanDefault,
        defaultDirs,
        dirsForHandle,
        listAllUserDirs,
        evict,
        userRoot,
        deleteUserDataDir: (handle) => {
            evict(handle);
            return deleteUserDataDir(dataRoot, handle);
        },
    };
}
