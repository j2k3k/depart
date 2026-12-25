/**
 * Depart Relay: permanent fork deletion and periodic orphan tidy-up (unused painted pictures,
 * backups of deleted stories, and orphaned Chat Books).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
    readHeaderAsync, PAINTED_IMAGE_EXT_RE, collectImageRefsInValue,
} from '../story-files.mjs';
import { isRealPathUnderParent, isSafeRegularFileUnder, safeUnlinkUnder } from '../util.mjs';

const PAINTED_BASENAME_RE = new RegExp(`^depart-[\\w.-]+\\.${PAINTED_IMAGE_EXT_RE.source}$`, 'i');
const PAINTED_JSON_URL_RE = new RegExp(
    `"((?:\\\\/|/)?user(?:\\\\/|/)images(?:\\\\/|/)(?:[^"\\\\]|\\\\.)+?(?:\\\\/|/)depart-[\\w.-]+\\.${PAINTED_IMAGE_EXT_RE.source})"`,
    'gi',
);
const PAINTED_INLINE_URL_RE = new RegExp(
    `(?:\\/)?user\\/images\\/[^"'<>\\)\\r\\n\\\\]+\\/depart-[\\w.-]+\\.${PAINTED_IMAGE_EXT_RE.source}`,
    'gi',
);

export const TIDY = {
    everyMs: 10 * 60000,
    newGraceMs: 2 * 3600000,
    goneGraceMs: 30 * 60000,
};

/** First line (JSON header) of a story file without loading the whole file. */
export const readHeader = readHeaderAsync;

export async function deleteForkBackups(backupsDir, integrity) {
    if (!backupsDir || !integrity) return 0;
    let removed = 0;
    let names = [];
    try {
        names = await fs.promises.readdir(backupsDir);
    } catch {
        return 0;
    }
    for (const name of names) {
        if (!name.startsWith('chat_') || !name.endsWith('.jsonl')) continue;
        const filePath = path.join(backupsDir, name);
        try {
            if (!(await isSafeRegularFileUnder(backupsDir, filePath))) continue;
            const meta = (await readHeader(filePath))?.chat_metadata;
            if (meta?.integrity === integrity && meta?.depart?.forkOf) {
                if (await safeUnlinkUnder(backupsDir, filePath)) removed++;
            }
        } catch { /* unreadable or already gone */ }
    }
    return removed;
}

export function paintedPicturesInText(text, urls = new Set()) {
    const str = String(text);
    if (!str.includes('images') || !str.includes('depart-')) return urls;
    for (const match of str.matchAll(PAINTED_JSON_URL_RE)) {
        try {
            const parsed = String(JSON.parse(match[0])).replace(/\\/g, '/').replace(/^\/+/, '');
            if (parsed.startsWith('user/images/')) urls.add(parsed);
        } catch { /* not a plain string */ }
    }
    for (const match of str.matchAll(PAINTED_INLINE_URL_RE)) {
        const clean = match[0].replace(/^\/+/, '');
        if (clean.startsWith('user/images/')) urls.add(clean);
    }
    return urls;
}

export async function paintedPicturesIn(filePath) {
    return paintedPicturesInText(await fs.promises.readFile(filePath, 'utf8'));
}

async function walkFiles(dir, { exts = [], onFile, onError = null, shouldStop = null } = {}) {
    if (!dir || shouldStop?.()) return;
    let entries;
    try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
        onError?.(error);
        return;
    }
    for (const entry of entries) {
        if (shouldStop?.()) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            await walkFiles(full, { exts, onFile, onError, shouldStop });
            continue;
        }
        if (exts.length && !exts.some(ext => entry.name.endsWith(ext))) continue;
        await onFile(full, entry);
    }
}

async function picturesStillShown(roots, urls, extraFiles = []) {
    const shown = new Set();
    const scanText = (text) => {
        for (const url of urls) {
            if (!shown.has(url) && (text.includes(url) || text.includes(JSON.stringify(url).slice(1, -1)))) {
                shown.add(url);
            }
        }
    };
    const shouldStop = () => shown.size === urls.size;
    for (const root of roots) {
        await walkFiles(root, {
            exts: ['.jsonl', '.json'],
            shouldStop,
            onFile: async (full) => {
                try { scanText(await fs.promises.readFile(full, 'utf8')); } catch { /* unreadable */ }
            },
        });
    }
    for (const { root, file } of extraFiles) {
        if (shouldStop()) break;
        try {
            if (!(await isSafeRegularFileUnder(root, file))) continue;
            scanText(await fs.promises.readFile(file, 'utf8'));
        } catch { /* missing or unreadable */ }
    }
    return shown;
}

function picturesTriesShow(memory, urls = new Set(), userHandle = '') {
    const tries = memory
        ? (userHandle && typeof memory.list === 'function'
            ? memory.list(userHandle)
            : (!userHandle && typeof memory.all === 'function' ? memory.all() : []))
        : [];
    for (const story of tries) {
        collectImageRefsInValue(story.chat, urls, { paintedOnly: true });
        collectImageRefsInValue(story.chat?.[0]?.chat_metadata?.depart?.tryPictureCards, urls, { paintedOnly: true });
        if (story.books) collectImageRefsInValue(story.books, urls, { paintedOnly: true });
        if (story.shared) collectImageRefsInValue(story.shared, urls, { paintedOnly: true });
        if (story.originals) collectImageRefsInValue(story.originals, urls, { paintedOnly: true });
    }
    return urls;
}

export async function deletePaintedPictures(dirs, urls, { memory, isPathUnderParent, userHandle = '' }) {
    if (!urls?.size || !dirs?.userImages) return 0;
    const handle = userHandle || dirs?.handle || '';
    const extraFiles = dirs.root ? [{ root: dirs.root, file: path.join(dirs.root, 'settings.json') }] : [];
    const shown = picturesTriesShow(
        memory,
        await picturesStillShown([dirs.chats, dirs.worlds].filter(Boolean), urls, extraFiles),
        handle,
    );
    let removed = 0;
    for (const url of urls) {
        if (shown.has(url) || !url.startsWith('user/images/')) continue;
        const file = path.join(dirs.userImages, ...url.slice('user/images/'.length).split('/'));
        if (!PAINTED_BASENAME_RE.test(path.basename(file)) || !isPathUnderParent(dirs.userImages, file)) continue;
        try {
            if (await safeUnlinkUnder(dirs.userImages, file)) removed++;
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[depart-relay] A picture could not be deleted', error.message);
        }
    }
    return removed;
}

async function readStories(dirs) {
    const stories = [];
    let complete = true;
    await walkFiles(dirs.chats, {
        exts: ['.jsonl'],
        onError: (error) => { if (error.code !== 'ENOENT') complete = false; },
        onFile: async (full) => {
            try {
                const text = await fs.promises.readFile(full, 'utf8');
                const first = text.split('\n', 1)[0].trim();
                const meta = first ? (JSON.parse(first)?.chat_metadata || {}) : {};
                const pictures = paintedPicturesInText(text);
                const extraBooks = Array.isArray(meta.depart?.extraBooks)
                    ? meta.depart.extraBooks.map(String).filter(Boolean)
                    : [];
                stories.push({
                    file: full,
                    pictures,
                    integrity: typeof meta.integrity === 'string' ? meta.integrity : '',
                    book: typeof meta.book === 'string' ? meta.book : '',
                    extraBooks,
                });
            } catch {
                complete = false;
            }
        },
    });
    return { stories, complete };
}

export async function bookBoundToStory(dirs, book) {
    const state = { bound: false, complete: true };
    await walkFiles(dirs.chats, {
        exts: ['.jsonl'],
        onError: (error) => { if (error.code !== 'ENOENT') state.complete = false; },
        onFile: async (full) => {
            try {
                const meta = (await readHeader(full))?.chat_metadata;
                const extra = Array.isArray(meta?.depart?.extraBooks) ? meta.depart.extraBooks : [];
                if (meta?.book === book || extra.includes(book)) state.bound = true;
            } catch {
                state.complete = false;
            }
        },
    });
    return state;
}

async function deleteWhenLongUnused(state, key, parentDir, file, now, goneGraceMs) {
    if (!(await isSafeRegularFileUnder(parentDir, file))) {
        state.unused.delete(key);
        return false;
    }
    const since = state.unused.get(key) ?? now;
    state.unused.set(key, since);
    if (now - since < goneGraceMs) return false;
    state.unused.delete(key);
    if (Array.isArray(state.wouldDelete)) {
        state.wouldDelete.push(file);
        return true;
    }
    try {
        return await safeUnlinkUnder(parentDir, file);
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[depart-relay] Tidy: could not delete', path.basename(file), error.message);
        return false;
    }
}

export async function tidyStories(dirs, state, { memory, sanitize, isPathUnderParent, userHandle = '', now = Date.now(), newGraceMs = TIDY.newGraceMs, goneGraceMs = TIDY.goneGraceMs } = {}) {
    state.unused ??= new Map();
    state.storyBooks ??= new Map();
    const report = { pictures: 0, backups: 0, books: 0 };
    const { stories, complete } = await readStories(dirs);
    if (!complete) return { ...report, skipped: 'a story could not be read' };

    const handle = userHandle || dirs?.handle || '';
    const shown = picturesTriesShow(memory, new Set(), handle);
    for (const story of stories) for (const url of story.pictures) shown.add(url);
    // Preserve portraits/pictures referenced by saved Story Cards books in dirs.worlds.
    // Fail closed if dirs.worlds or any book cannot be read so we never delete live portraits.
    if (dirs.worlds) {
        let worldFiles = [];
        try {
            worldFiles = await fs.promises.readdir(dirs.worlds);
        } catch (error) {
            if (error.code !== 'ENOENT') return { ...report, skipped: 'a world book could not be read' };
        }
        for (const wf of worldFiles.filter(n => n.endsWith('.json'))) {
            try {
                paintedPicturesInText(await fs.promises.readFile(path.join(dirs.worlds, wf), 'utf8'), shown);
            } catch (error) {
                if (error.code !== 'ENOENT') return { ...report, skipped: 'a world book could not be read' };
            }
        }
    }
    // Preserve portraits/pictures referenced by Picture Cards in settings.json.
    // Fail closed if settings.json exists and cannot be read so we never delete live Picture Card portraits.
    if (dirs.root) {
        const settingsPath = path.join(dirs.root, 'settings.json');
        try {
            const lst = await fs.promises.lstat(settingsPath);
            if (lst.isFile() && isRealPathUnderParent(dirs.root, settingsPath)) {
                paintedPicturesInText(await fs.promises.readFile(settingsPath, 'utf8'), shown);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') return { ...report, skipped: 'settings could not be read' };
        }
    }
    let folders = [];
    try { folders = dirs.userImages ? await fs.promises.readdir(dirs.userImages, { withFileTypes: true }) : []; } catch { folders = []; }
    for (const folder of folders.filter(f => f.isDirectory())) {
        let files = [];
        try { files = await fs.promises.readdir(path.join(dirs.userImages, folder.name)); } catch { continue; }
        for (const name of files.filter(n => PAINTED_BASENAME_RE.test(n))) {
            const file = path.join(dirs.userImages, folder.name, name);
            const url = `user/images/${folder.name}/${name}`;
            let lst;
            try { lst = await fs.promises.lstat(file); } catch { continue; }
            if (!lst.isFile() || !isRealPathUnderParent(dirs.userImages, file)) continue;
            const mtimeMs = lst.mtimeMs;
            if (shown.has(url) || now - mtimeMs < newGraceMs) { state.unused.delete(`picture:${url}`); continue; }
            if (await deleteWhenLongUnused(state, `picture:${url}`, dirs.userImages, file, now, goneGraceMs)) report.pictures++;
        }
    }

    const live = new Set(stories.map(story => story.integrity).filter(Boolean));
    let backups = [];
    try { backups = dirs.backups ? await fs.promises.readdir(dirs.backups) : []; } catch { backups = []; }
    for (const name of backups.filter(n => /^chat_.*\.jsonl$/.test(n))) {
        const file = path.join(dirs.backups, name);
        if (!(await isSafeRegularFileUnder(dirs.backups, file))) continue;
        let integrity = '';
        try { integrity = (await readHeader(file))?.chat_metadata?.integrity || ''; } catch { continue; }
        if (!integrity || live.has(integrity)) { state.unused.delete(`backup:${name}`); continue; }
        if (await deleteWhenLongUnused(state, `backup:${name}`, dirs.backups, file, now, goneGraceMs)) report.backups++;
    }

    const present = new Set(stories.map(story => story.file));
    const bound = new Set();
    for (const story of stories) {
        if (story.book) bound.add(story.book);
        for (const extra of story.extraBooks || []) bound.add(extra);
    }
    for (const book of bound) state.unused.delete(`book:${book}`);
    for (const [file, book] of [...state.storyBooks]) {
        if (present.has(file)) continue;
        if (!book || !book.startsWith('Chat Book ') || bound.has(book) || !dirs.worlds) {
            if (book) state.unused.delete(`book:${book}`);
            state.storyBooks.delete(file);
            continue;
        }
        const bookPath = path.join(dirs.worlds, sanitize(`${book}.json`));
        if (!isPathUnderParent(dirs.worlds, bookPath) || !(await isSafeRegularFileUnder(dirs.worlds, bookPath))) {
            state.storyBooks.delete(file);
            state.unused.delete(`book:${book}`);
            continue;
        }
        if (await deleteWhenLongUnused(state, `book:${book}`, dirs.worlds, bookPath, now, goneGraceMs)) {
            report.books++;
            state.storyBooks.delete(file);
        }
    }
    for (const story of stories) state.storyBooks.set(story.file, story.book);
    return report;
}
