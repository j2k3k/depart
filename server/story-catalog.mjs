/**
 * Always-on, zero-disk-surface O(1) in-RAM StoryCatalog for Depart.
 *
 * Indexes saved Library metadata, `integrity -> file` lineage (`forkOf.parentIntegrity`),
 * `image_refs` across saved stories + Story Cards books, and `book_refs` purely in RAM.
 *
 * Hard privacy invariants:
 *  - ZERO disk files created (no sidecar DB, no cache file, zero backup/Try surface).
 *  - NEVER indexes private Tries (`depart.tryId`, `depart.forkOf.temporary`, unkept `Depart Try *`,
 *    or any payload containing `/api/relay/memory/`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { storyStamp } from './storage-core.mjs';
import {
    ANY_INLINE_IMAGE_RE, charFolder, resolveBookPath, isTryArtifact, collectImageRefsInValue,
} from './story-files.mjs';
import { isPathUnderParent, isRealPathUnderParent } from './util.mjs';
import { MEMORY_PICTURE_PREFIX } from '../shared/lib/constants.js';
import { resolveStoryWorldRules, summarizeWorldRules } from '../shared/lib/world-rules.js';

const MAX_INMEM_READ_BYTES = 16 * 1024 * 1024;
const JSON_IMAGE_RE = /"((?:\\\/|\/)?user(?:\\\/|\/)images(?:\\\/|\/)(?:[^"\\]|\\.)+)"/g;

function canonicalAvatarKey(avatar) {
    try {
        return `${charFolder(avatar)}.png`;
    } catch {
        const raw = String(avatar || '').replace(/\.png$/i, '');
        return raw ? `${raw}.png` : '';
    }
}

function computeWorldRulesSummary(cm) {
    const wr = cm?.depart?.worldRules;
    if (!wr || typeof wr !== 'object' || Array.isArray(wr) || wr.enabled === false) return null;
    const resolved = resolveStoryWorldRules({ meta: cm });
    if (!resolved.enabled) return null;
    return {
        name: resolved.name || 'Custom World Rules',
        source: resolved._source,
        tags: summarizeWorldRules(resolved),
    };
}

function normalizeImageUrl(raw) {
    const clean = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    return clean.startsWith('user/images/') ? clean : '';
}

export function extractImageRefs(text, out = new Set()) {
    if (typeof text !== 'string' || !text.includes('user') || !text.includes('images')) return out;
    for (const m of text.matchAll(JSON_IMAGE_RE)) {
        try {
            const url = normalizeImageUrl(JSON.parse(m[0]));
            if (url) out.add(url);
        } catch { /* ignore malformed string */ }
    }
    for (const m of text.matchAll(ANY_INLINE_IMAGE_RE)) {
        const url = normalizeImageUrl(m[0]);
        if (url) out.add(url);
    }
    return out;
}

function parseLargeStoryFileSinglePass(filePath, baseName, avatar, st) {
    const refs = new Set();
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(65536);
    const decoder = new StringDecoder('utf8');
    const headerChunks = [];
    let headerBytes = 0;
    let headerDone = false;
    let header = {};
    let cm = {};
    let lineCount = 0;
    let hasContentOnLine = false;
    let carry = '';
    let prevTail = Buffer.alloc(0);
    let curTail = Buffer.alloc(0);
    try {
        for (;;) {
            const n = fs.readSync(fd, buf, 0, buf.length, null);
            if (!n) break;
            const slice = buf.subarray(0, n);

            if (!headerDone) {
                const nl = slice.indexOf(0x0a);
                if (nl >= 0) {
                    if (headerBytes + nl > MAX_INMEM_READ_BYTES) {
                        console.warn(`[depart] Story header exceeds ${MAX_INMEM_READ_BYTES} bytes, skipping catalog index: ${baseName}`);
                        return null;
                    }
                    headerChunks.push(Buffer.from(slice.subarray(0, nl)));
                    headerDone = true;
                    const firstLine = Buffer.concat(headerChunks).toString('utf8').trim();
                    headerChunks.length = 0;
                    header = firstLine ? JSON.parse(firstLine) : {};
                    cm = header?.chat_metadata || {};
                    if (isTryArtifact({ baseName, meta: cm })) return null;
                } else {
                    if (headerBytes + n > MAX_INMEM_READ_BYTES) {
                        console.warn(`[depart] Story header exceeds ${MAX_INMEM_READ_BYTES} bytes, skipping catalog index: ${baseName}`);
                        return null;
                    }
                    headerChunks.push(Buffer.from(slice));
                    headerBytes += n;
                }
            }

            for (let i = 0; i < n; i++) {
                const b = slice[i];
                if (b === 0x0a) {
                    if (hasContentOnLine) lineCount++;
                    hasContentOnLine = false;
                } else if (b !== 0x0d && b !== 0x20 && b !== 0x09) {
                    hasContentOnLine = true;
                }
            }

            const text = carry + decoder.write(slice);
            if (text.includes(MEMORY_PICTURE_PREFIX)) return null;
            extractImageRefs(text, refs);
            carry = text.slice(-512);

            prevTail = curTail;
            curTail = Buffer.from(slice);
        }
        const flushed = decoder.end();
        if (flushed) {
            const text = carry + flushed;
            if (text.includes(MEMORY_PICTURE_PREFIX)) return null;
            extractImageRefs(text, refs);
        }
        if (hasContentOnLine) lineCount++;
        if (!headerDone) {
            const firstLine = Buffer.concat(headerChunks).toString('utf8').trim();
            header = firstLine ? JSON.parse(firstLine) : {};
            cm = header?.chat_metadata || {};
            if (isTryArtifact({ baseName, meta: cm })) return null;
        }
    } finally {
        fs.closeSync(fd);
    }

    let last = null;
    if (lineCount > 1 && (prevTail.length || curTail.length)) {
        const combined = prevTail.length ? Buffer.concat([prevTail, curTail]) : curTail;
        const tailBuf = combined.length > 65536 ? combined.subarray(combined.length - 65536) : combined;
        const tailLines = tailBuf.toString('utf8').split(/\r?\n/);
        for (let i = tailLines.length - 1; i >= 0; i--) {
            const trimmed = tailLines[i].trim();
            if (trimmed) {
                try { last = JSON.parse(trimmed); } catch { /* truncated tail if >64KB single passage */ }
                break;
            }
        }
    }

    return buildStoryRecord({
        filePath,
        avatar,
        baseName,
        st,
        cm,
        preview: typeof last?.mes === 'string' ? last.mes : '',
        count: Math.max(0, lineCount - 1),
        imageRefs: refs,
    });
}

const dirStamp = (dirPath) => {
    const st = fs.statSync(dirPath, { bigint: true, throwIfNoEntry: false });
    return st?.isDirectory() ? `${st.ino}:${st.mtimeNs}` : 'missing';
};

const parentKey = (avatar, file) => `${canonicalAvatarKey(avatar)}\0${String(file || '').replace(/\.jsonl$/i, '')}`;

function addToSetMap(map, key, val) {
    if (!key) return;
    let set = map.get(key);
    if (!set) map.set(key, (set = new Set()));
    set.add(val);
}

function removeFromSetMap(map, key, val) {
    const set = key ? map.get(key) : null;
    if (!set) return;
    set.delete(val);
    if (set.size === 0) map.delete(key);
}

function buildStoryRecord({ filePath, avatar, baseName, st, cm, preview, count, imageRefs }) {
    const dep = cm?.depart || {};
    const forkOf = dep.forkOf && typeof dep.forkOf === 'object' && !Array.isArray(dep.forkOf)
        ? { ...dep.forkOf }
        : null;
    const extraBooks = Array.isArray(dep.extraBooks) ? dep.extraBooks.map(String).filter(Boolean) : [];
    return {
        filePath,
        avatar: canonicalAvatarKey(avatar),
        file: baseName,
        stamp: `${st.ino}:${st.size}:${st.mtimeNs}`,
        title: dep.title || baseName,
        preview: String(preview || '').slice(0, 260),
        count: Math.max(0, Number(count) || 0),
        mtime: Number(st.mtimeMs),
        integrity: typeof cm?.integrity === 'string' ? cm.integrity : '',
        forkOf,
        book: typeof cm?.book === 'string' ? cm.book : '',
        extraBooks,
        imageRefs,
        worldRulesSummary: computeWorldRulesSummary(cm),
    };
}

function parseStoryFileSinglePass(filePath, entryName, avatar, st) {
    const baseName = entryName.replace(/\.jsonl$/i, '');
    if (Number(st.size) > MAX_INMEM_READ_BYTES) {
        return parseLargeStoryFileSinglePass(filePath, baseName, avatar, st);
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    let firstLine = '';
    let lastLine = '';
    let lineCount = 0;
    let start = 0;
    while (start < raw.length) {
        let nl = raw.indexOf('\n', start);
        if (nl < 0) nl = raw.length;
        const trimmed = raw.slice(start, nl).trim();
        if (trimmed) {
            if (lineCount === 0) firstLine = trimmed;
            lastLine = trimmed;
            lineCount++;
        }
        start = nl + 1;
    }
    const header = firstLine ? JSON.parse(firstLine) : {};
    const cm = header?.chat_metadata || {};
    if (isTryArtifact({ baseName, meta: cm, serialized: raw })) return null;

    let last = null;
    if (lineCount > 1 && lastLine) {
        try { last = JSON.parse(lastLine); } catch { /* ignore malformed tail */ }
    }
    return buildStoryRecord({
        filePath, avatar, baseName, st, cm,
        preview: typeof last?.mes === 'string' ? last.mes : '',
        count: lineCount - 1,
        imageRefs: extractImageRefs(raw),
    });
}

function makeBucket() {
    return {
        chatsInitialized: false,
        worldsInitialized: false,
        chatsRootStamp: '',
        worldsRootStamp: '',
        folderStamps: new Map(),      // folderPath -> dirStamp
        stories: new Map(),           // filePath -> StoryRecord
        byAvatar: new Map(),          // avatar -> Set<filePath>
        byAvatarFile: new Map(),      // parentKey(avatar, file) -> filePath
        byIntegrity: new Map(),       // integrity -> Set<filePath>
        byParentIntegrity: new Map(), // parentIntegrity -> Set<filePath>
        byParentFile: new Map(),      // parentKey(avatar, parentFile) -> Set<filePath>
        bookRefs: new Map(),          // bookName -> Set<filePath>
        books: new Map(),             // bookPath -> { name, stamp, imageRefs }
        imageRefs: new Map(),         // canonicalUrl -> Set<sourceKey>
        settingsStamp: '',
        settingsImageRefs: new Set(),
    };
}

export function createStoryCatalog() {
    const buckets = new Map(); // resolvedRoot -> bucket

    function getBucket(dirs) {
        const root = path.resolve(dirs?.root || '');
        let bucket = buckets.get(root);
        if (!bucket) buckets.set(root, (bucket = makeBucket()));
        return bucket;
    }

    function updateIndexEntry(bucket, rec, adding) {
        const op = adding ? addToSetMap : removeFromSetMap;
        const fp = rec.filePath;
        op(bucket.byAvatar, rec.avatar, fp);
        const afKey = parentKey(rec.avatar, rec.file);
        if (adding) bucket.byAvatarFile.set(afKey, fp);
        else if (bucket.byAvatarFile.get(afKey) === fp) bucket.byAvatarFile.delete(afKey);
        op(bucket.byIntegrity, rec.integrity, fp);
        if (rec.forkOf?.parentIntegrity) op(bucket.byParentIntegrity, rec.forkOf.parentIntegrity, fp);
        if (rec.forkOf?.chat) op(bucket.byParentFile, parentKey(rec.avatar, rec.forkOf.chat), fp);
        if (rec.book) op(bucket.bookRefs, rec.book, fp);
        for (const extra of rec.extraBooks) op(bucket.bookRefs, extra, fp);
        const srcKey = `story:${fp}`;
        for (const url of rec.imageRefs) op(bucket.imageRefs, url, srcKey);
    }

    function detachStory(bucket, filePath) {
        const prev = bucket.stories.get(filePath);
        if (!prev) return;
        bucket.stories.delete(filePath);
        updateIndexEntry(bucket, prev, false);
    }

    function attachStory(bucket, rec) {
        detachStory(bucket, rec.filePath);
        bucket.stories.set(rec.filePath, rec);
        updateIndexEntry(bucket, rec, true);
    }

    function detachBook(bucket, bookPath) {
        const prev = bucket.books.get(bookPath);
        if (!prev) return;
        bucket.books.delete(bookPath);
        const srcKey = `book:${bookPath}`;
        for (const url of prev.imageRefs) removeFromSetMap(bucket.imageRefs, url, srcKey);
    }

    function attachBook(bucket, bookPath, name, stamp, imageRefs) {
        detachBook(bucket, bookPath);
        bucket.books.set(bookPath, { name, stamp, imageRefs });
        const srcKey = `book:${bookPath}`;
        for (const url of imageRefs) addToSetMap(bucket.imageRefs, url, srcKey);
    }

    function refreshFolderStamps(bucket, dirs, dir) {
        if (!bucket.chatsInitialized) return;
        const stamp = dirStamp(dir);
        if (stamp === 'missing') bucket.folderStamps.delete(dir);
        else bucket.folderStamps.set(dir, stamp);
        if (dirs?.chats) bucket.chatsRootStamp = dirStamp(dirs.chats);
    }

    function syncFolder(bucket, dirs, folderName) {
        const folderPath = path.join(dirs.chats, folderName);
        if (!isPathUnderParent(dirs.chats, folderPath)) return;
        const avatar = canonicalAvatarKey(folderName);
        try {
            const folderLst = fs.lstatSync(folderPath);
            if (!folderLst.isDirectory() || !isRealPathUnderParent(dirs.chats, folderPath)) return;
        } catch {
            bucket.folderStamps.delete(folderPath);
            for (const fp of [...(bucket.byAvatar.get(avatar) || [])]) detachStory(bucket, fp);
            return;
        }
        const curStamp = dirStamp(folderPath);
        if (curStamp === 'missing') {
            bucket.folderStamps.delete(folderPath);
            for (const fp of [...(bucket.byAvatar.get(avatar) || [])]) detachStory(bucket, fp);
            return;
        }
        if (bucket.folderStamps.get(folderPath) === curStamp) return;

        let names;
        try { names = fs.readdirSync(folderPath); } catch { return; }
        const seen = new Set();
        for (const entry of names) {
            if (!entry.endsWith('.jsonl')) continue;
            const filePath = path.join(folderPath, entry);
            seen.add(filePath);
            try {
                const st = fs.lstatSync(filePath, { bigint: true });
                if (!st.isFile() || !isRealPathUnderParent(dirs.chats, filePath)) {
                    detachStory(bucket, filePath);
                    continue;
                }
                const stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
                if (bucket.stories.get(filePath)?.stamp === stamp) continue;
                const rec = parseStoryFileSinglePass(filePath, entry, avatar, st);
                if (rec) attachStory(bucket, rec);
                else detachStory(bucket, filePath);
            } catch { /* skip unreadable chat */ }
        }
        for (const fp of [...(bucket.byAvatar.get(avatar) || [])]) {
            if (!seen.has(fp)) detachStory(bucket, fp);
        }
        bucket.folderStamps.set(folderPath, curStamp);
    }

    function syncChats(dirs) {
        const bucket = getBucket(dirs);
        if (!dirs?.chats) return bucket;
        const curRootStamp = dirStamp(dirs.chats);
        if (curRootStamp === 'missing') {
            for (const fp of [...bucket.stories.keys()]) detachStory(bucket, fp);
            bucket.folderStamps.clear();
            bucket.chatsRootStamp = 'missing';
            bucket.chatsInitialized = true;
            return bucket;
        }
        if (!bucket.chatsInitialized || bucket.chatsRootStamp !== curRootStamp) {
            let entries = [];
            try { entries = fs.readdirSync(dirs.chats, { withFileTypes: true }); } catch { return bucket; }
            const liveFolders = new Set();
            for (const ent of entries) {
                if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
                liveFolders.add(path.join(dirs.chats, ent.name));
                syncFolder(bucket, dirs, ent.name);
            }
            for (const fp of [...bucket.folderStamps.keys()]) {
                if (liveFolders.has(fp)) continue;
                bucket.folderStamps.delete(fp);
                const av = canonicalAvatarKey(path.basename(fp));
                for (const storyPath of [...(bucket.byAvatar.get(av) || [])]) detachStory(bucket, storyPath);
            }
            bucket.chatsRootStamp = curRootStamp;
            bucket.chatsInitialized = true;
            return bucket;
        }
        for (const folderPath of [...bucket.folderStamps.keys()]) {
            syncFolder(bucket, dirs, path.basename(folderPath));
        }
        return bucket;
    }

    function syncWorlds(dirs) {
        const bucket = getBucket(dirs);
        if (!dirs?.worlds) return bucket;
        const curStamp = dirStamp(dirs.worlds);
        if (curStamp === 'missing') {
            for (const bp of [...bucket.books.keys()]) detachBook(bucket, bp);
            bucket.worldsRootStamp = 'missing';
            bucket.worldsInitialized = true;
            return bucket;
        }
        if (bucket.worldsInitialized && bucket.worldsRootStamp === curStamp) return bucket;

        let entries = [];
        try { entries = fs.readdirSync(dirs.worlds); } catch { return bucket; }
        const seen = new Set();
        for (const entry of entries) {
            if (!entry.endsWith('.json')) continue;
            const full = path.join(dirs.worlds, entry);
            seen.add(full);
            try {
                const st = fs.lstatSync(full, { bigint: true });
                if (!st.isFile() || !isRealPathUnderParent(dirs.worlds, full)) {
                    detachBook(bucket, full);
                    continue;
                }
                const stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
                if (bucket.books.get(full)?.stamp === stamp) continue;
                const text = fs.readFileSync(full, 'utf8');
                if (text.includes(MEMORY_PICTURE_PREFIX)) detachBook(bucket, full);
                else attachBook(bucket, full, entry.slice(0, -5), stamp, extractImageRefs(text));
            } catch { /* skip unreadable book */ }
        }
        for (const bp of [...bucket.books.keys()]) {
            if (!seen.has(bp)) detachBook(bucket, bp);
        }
        bucket.worldsRootStamp = curStamp;
        bucket.worldsInitialized = true;
        return bucket;
    }

    function syncSettings(dirs) {
        const bucket = getBucket(dirs);
        if (!dirs?.root) return bucket;
        const settingsPath = path.join(dirs.root, 'settings.json');
        const st = fs.lstatSync(settingsPath, { bigint: true, throwIfNoEntry: false });
        if (!st || !st.isFile() || !isRealPathUnderParent(dirs.root, settingsPath)) {
            if (bucket.settingsStamp !== 'missing') {
                bucket.settingsImageRefs = new Set();
                bucket.settingsStamp = 'missing';
            }
            return bucket;
        }
        const stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
        if (bucket.settingsStamp === stamp) return bucket;
        try {
            const text = fs.readFileSync(settingsPath, 'utf8');
            bucket.settingsImageRefs = extractImageRefs(text);
        } catch {
            bucket.settingsImageRefs = new Set();
        }
        bucket.settingsStamp = stamp;
        return bucket;
    }

    function indexStoryFromLines(dirs, avatar, filePath, lines, serialized = '') {
        const bucket = getBucket(dirs);
        const baseName = path.basename(filePath).replace(/\.jsonl$/i, '');
        const cm = lines?.[0]?.chat_metadata || {};
        const bodyText = serialized || lines.map(l => JSON.stringify(l)).join('\n');
        const st = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
        if (!st?.isFile() || isTryArtifact({ baseName, meta: cm, serialized: bodyText })) {
            detachStory(bucket, filePath);
            return null;
        }
        const last = lines.length > 1 ? lines[lines.length - 1] : null;
        const rec = buildStoryRecord({
            filePath,
            avatar: canonicalAvatarKey(avatar),
            baseName,
            st,
            cm,
            preview: typeof last?.mes === 'string' ? last.mes : '',
            count: lines.length - 1,
            imageRefs: extractImageRefs(bodyText),
        });
        attachStory(bucket, rec);
        refreshFolderStamps(bucket, dirs, path.dirname(filePath));
        return rec;
    }

    function indexStoryFromDisk(dirs, avatar, filePath) {
        const bucket = getBucket(dirs);
        const st = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
        if (!st?.isFile()) {
            detachStory(bucket, filePath);
            return null;
        }
        try {
            const rec = parseStoryFileSinglePass(filePath, path.basename(filePath), canonicalAvatarKey(avatar), st);
            if (rec) attachStory(bucket, rec);
            else detachStory(bucket, filePath);
            refreshFolderStamps(bucket, dirs, path.dirname(filePath));
            return rec;
        } catch {
            return null;
        }
    }

    function removeStory(dirs, filePath) {
        const bucket = getBucket(dirs);
        detachStory(bucket, filePath);
        refreshFolderStamps(bucket, dirs, path.dirname(filePath));
    }

    function moveStoryEntry(dirs, avatar, fromPath, toPath) {
        removeStory(dirs, fromPath);
        if (toPath) indexStoryFromDisk(dirs, avatar, toPath);
    }

    function refreshBook(dirs, bookName) {
        if (!dirs?.worlds || !bookName) return;
        const bucket = getBucket(dirs);
        let target;
        try { target = resolveBookPath(dirs, bookName); } catch { return; }
        const st = fs.statSync(target.file, { bigint: true, throwIfNoEntry: false });
        if (!st?.isFile()) {
            detachBook(bucket, target.file);
        } else {
            try {
                const text = fs.readFileSync(target.file, 'utf8');
                if (text.includes(MEMORY_PICTURE_PREFIX)) detachBook(bucket, target.file);
                else attachBook(bucket, target.file, target.safe, storyStamp(target.file), extractImageRefs(text));
            } catch { /* ignore unreadable */ }
        }
        if (bucket.worldsInitialized) bucket.worldsRootStamp = dirStamp(dirs.worlds);
    }

    function resolveParentIntegrity(dirs, avatar, forkOf) {
        if (!forkOf || typeof forkOf !== 'object') return '';
        if (typeof forkOf.parentIntegrity === 'string' && forkOf.parentIntegrity) return forkOf.parentIntegrity;
        if (!forkOf.chat) return '';
        const bucket = syncChats(dirs);
        const fp = bucket.byAvatarFile.get(parentKey(avatar, forkOf.chat));
        return (fp && bucket.stories.get(fp)?.integrity) || '';
    }

    function listLibraryStories(dirs, characters, displayCharacterName) {
        const bucket = syncChats(dirs);
        const stories = [];
        for (const c of characters) {
            const charName = displayCharacterName(c.name || c.avatar);
            const avatarKey = canonicalAvatarKey(c.avatar);
            for (const fp of bucket.byAvatar.get(avatarKey) || []) {
                const rec = bucket.stories.get(fp);
                if (!rec) continue;
                const forkOf = rec.forkOf ? { ...rec.forkOf } : null;
                if (forkOf && !forkOf.parentIntegrity && forkOf.chat) {
                    const parentPath = bucket.byAvatarFile.get(parentKey(avatarKey, forkOf.chat));
                    const parentInt = parentPath ? bucket.stories.get(parentPath)?.integrity : '';
                    if (parentInt) forkOf.parentIntegrity = parentInt;
                }
                stories.push({
                    avatar: c.avatar,
                    characterName: charName,
                    file: rec.file,
                    title: rec.title,
                    preview: rec.preview.slice(0, 140),
                    count: rec.count,
                    mtime: rec.mtime,
                    integrity: rec.integrity,
                    forkOf,
                });
            }
        }
        return stories.sort((a, b) => b.mtime - a.mtime);
    }

    function listWorldRulesSources(dirs) {
        const bucket = syncChats(dirs);
        const stories = [];
        for (const rec of bucket.stories.values()) {
            if (!rec.worldRulesSummary) continue;
            stories.push({
                avatar: rec.avatar,
                file: rec.file,
                title: String(rec.title || rec.file),
                rulesName: rec.worldRulesSummary.name,
                source: rec.worldRulesSummary.source,
                tags: [...rec.worldRulesSummary.tags],
            });
        }
        return stories.sort((a, b) => a.avatar.localeCompare(b.avatar) || a.file.localeCompare(b.file));
    }

    function findByIntegrity(dirs, integrity) {
        if (!integrity) return null;
        const bucket = syncChats(dirs);
        const first = bucket.byIntegrity.get(String(integrity))?.values().next().value;
        return first ? (bucket.stories.get(first) || null) : null;
    }

    function findByAvatarAndFile(dirs, avatar, file) {
        const bucket = syncChats(dirs);
        const fp = bucket.byAvatarFile.get(parentKey(avatar, file));
        return fp ? (bucket.stories.get(fp) || null) : null;
    }

    function findChildren(dirs, avatar, parentFile, parentIntegrity = '', { sameAvatarOnly = false } = {}) {
        const bucket = syncChats(dirs);
        const targetAvatar = canonicalAvatarKey(avatar);
        const hits = new Set();
        if (parentIntegrity) {
            for (const fp of bucket.byParentIntegrity.get(parentIntegrity) || []) {
                if (sameAvatarOnly && bucket.stories.get(fp)?.avatar !== targetAvatar) continue;
                hits.add(fp);
            }
        }
        if (parentFile) {
            for (const fp of bucket.byParentFile.get(parentKey(targetAvatar, parentFile)) || []) hits.add(fp);
        }
        return [...hits].map(fp => bucket.stories.get(fp)).filter(Boolean);
    }

    function getBookRefs(dirs, bookName) {
        if (!bookName) return [];
        return [...(syncChats(dirs).bookRefs.get(String(bookName)) || [])];
    }

    function isImageReferenced(dirs, imageUrl, memory = null, userHandle = '') {
        const canonical = normalizeImageUrl(imageUrl);
        if (!canonical) return false;

        const tries = memory
            ? (userHandle && typeof memory.list === 'function'
                ? memory.list(userHandle)
                : (!userHandle && typeof memory.all === 'function' ? memory.all() : []))
            : [];
        if (tries.length) {
            const tryRefs = new Set();
            for (const story of tries) {
                collectImageRefsInValue(story.chat, tryRefs);
                collectImageRefsInValue(story.chat?.[0]?.chat_metadata?.depart?.tryPictureCards, tryRefs);
                collectImageRefsInValue(story.tryPictureCards, tryRefs);
                if (story.books) collectImageRefsInValue(story.books, tryRefs);
                if (story.shared) collectImageRefsInValue(story.shared, tryRefs);
                if (story.originals) collectImageRefsInValue(story.originals, tryRefs);
                if (tryRefs.has(canonical)) return true;
            }
        }
        if (!dirs || (!dirs.chats && !dirs.worlds && !dirs.root)) return false;
        const bucket = syncChats(dirs);
        syncWorlds(dirs);
        syncSettings(dirs);
        return bucket.imageRefs.has(canonical) || bucket.settingsImageRefs.has(canonical);
    }

    function evictBucket(dirsOrRoot) {
        const root = path.resolve(typeof dirsOrRoot === 'string' ? dirsOrRoot : (dirsOrRoot?.root || ''));
        if (!root) return false;
        return buckets.delete(root);
    }

    function stats(dirs) {
        const bucket = syncChats(dirs);
        syncWorlds(dirs);
        return {
            stories: bucket.stories.size,
            books: bucket.books.size,
            imageRefs: bucket.imageRefs.size,
            integrityCount: bucket.byIntegrity.size,
        };
    }

    return {
        indexStoryFromLines,
        indexStoryFromDisk,
        removeStory,
        moveStoryEntry,
        refreshBook,
        syncChats,
        syncWorlds,
        resolveParentIntegrity,
        listLibraryStories,
        listWorldRulesSources,
        findByIntegrity,
        findByAvatarAndFile,
        findChildren,
        getBookRefs,
        isImageReferenced,
        evictBucket,
        stats,
    };
}
