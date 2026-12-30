/**
 * Depart Relay: stories kept only in memory (a "try" the player may keep or discard).
 *
 * A try never touches the disk. Its story, its own copy of the Story Cards and its pictures live here, in Depart's
 * server process, until the player keeps it (then `persist` writes it out as an ordinary fork) or discards it (then it's
 * dropped). The page applies edits to shared books only with explicit permission to share.
 * A server restart forgets the Try (a page
 * that still has it open cannot recreate or save it with a late request).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { publish } from './keep.mjs';
import { closeTryVoices, keptVoiceFiles } from './voice/session.mjs';
import { MEMORY_PICTURE_PREFIX, MEMORY_URL_RE, STAGED_URL_RE } from '../../shared/lib/constants.js';

export { MEMORY_PICTURE_PREFIX };

const MEMORY_LIMITS = {
    stories: 6,
    pictureBytes: 8 * 1024 * 1024,
    totalBytes: 200 * 1024 * 1024,
    globalTotalBytes: 512 * 1024 * 1024,
    idleTtlMs: 24 * 60 * 60 * 1000,
};

/** The complete identity of a story: a chat filename alone is not unique. */
const fileId = (file) => String(file || '').replace(/\.jsonl$/, '');
const avatarKey = (avatar) => String(avatar || '').replace(/\.png$/i, '');
const storyKey = (user, avatar, file) => JSON.stringify([String(user || ''), avatarKey(avatar), fileId(file)]);

const jsonBytes = (value) => value == null ? 0 : Buffer.byteLength(JSON.stringify(value));

export function createMemoryStore(limits = {}) {
    const cfg = { ...MEMORY_LIMITS, ...(limits && typeof limits === 'object' ? limits : {}) };
    if (cfg.globalTotalBytes < cfg.totalBytes) cfg.globalTotalBytes = cfg.totalBytes;
    const users = new Map(); // user -> Map(storyKey -> story)
    const userBytes = new Map(); // user -> incremental byte total across user's Tries
    let globalBytes = 0;
    const of = (user) => {
        if (!users.has(user)) users.set(user, new Map());
        return users.get(user);
    };
    const totalFor = (user) => userBytes.get(user) || 0;
    const assertWithinBudget = (user, delta, message) => {
        if (delta <= 0) return;
        if (totalFor(user) + delta > cfg.totalBytes || globalBytes + delta > cfg.globalTotalBytes) {
            throw new Error(message);
        }
    };
    const applyDelta = (user, story, delta) => {
        if (!delta) return;
        story._totalBytes = Math.max(0, (story._totalBytes || 0) + delta);
        const nextUser = Math.max(0, totalFor(user) + delta);
        if (nextUser === 0) userBytes.delete(user);
        else userBytes.set(user, nextUser);
        globalBytes = Math.max(0, globalBytes + delta);
    };

    return {
        /** A new Try, or the same one again after the page reloads. */
        create(user, { file, avatar, parent = '', book = '', character = '', isolated = false, localOnly = false }) {
            const stories = of(user);
            const name = fileId(file);
            const key = storyKey(user, avatar, name);
            if (stories.has(key)) {
                if (isolated || stories.get(key).isolated) throw new Error('This Try is already open');
                return stories.get(key);
            }
            if (book && [...stories.values()].some(s => avatarKey(s.avatar) === avatarKey(avatar) && s.book === book)) throw new Error('This Story Cards copy is already in use');
            if (stories.size >= cfg.stories) throw new Error('Too many tries open at once: keep or discard one first');
            const now = Date.now();
            const story = {
                id: randomBytes(8).toString('hex'),
                isolated,
                localOnly: Boolean(localOnly),
                file: name,
                avatar: String(avatar || ''),
                parent,
                book,
                character,
                chat: null,
                books: new Map(),
                shared: new Map(),
                originals: new Map(), // immutable snapshots from first read, until first edit
                bookRevisions: new Map(),
                pictures: new Map(),
                _bookBytes: new Map(),
                _originalBytes: new Map(),
                _sharedBytes: new Map(),
                _totalBytes: 0,
                version: 0,
                size: 0,
                created: now,
                lastTouched: now,
            };
            stories.set(key, story);
            return story;
        },
        get(user, file, avatar) {
            if (avatar !== undefined) return of(user).get(storyKey(user, avatar, file)) || null;
            // Compatibility: only a unique filename can stand in for a missing character.
            const matches = [...of(user).values()].filter(story => story.file === fileId(file));
            return matches.length === 1 ? matches[0] : null;
        },
        byId: (user, id) => [...of(user).values()].find(story => story.id === id) || null,
        byBook(user, name, avatar) {
            const matches = [...of(user).values()].filter(story => story.book === name && (avatar === undefined || avatarKey(story.avatar) === avatarKey(avatar)));
            return matches.length === 1 ? matches[0] : null;
        },
        list: (user) => [...of(user).values()],
        /** Keep in-memory Try parent references aligned when a saved parent story is renamed on disk. */
        renameParent(user, avatar, oldParent, newParent) {
            const targetAvatar = avatarKey(avatar);
            const oldId = fileId(oldParent);
            const newId = fileId(newParent);
            if (!oldId || !newId || oldId === newId) return 0;
            let updated = 0;
            for (const story of of(user).values()) {
                if (avatarKey(story.avatar) !== targetAvatar) continue;
                let changed = false;
                if (fileId(story.parent) === oldId) {
                    story.parent = newId;
                    changed = true;
                }
                const forkOf = Array.isArray(story.chat) ? story.chat[0]?.chat_metadata?.depart?.forkOf : null;
                if (forkOf && fileId(forkOf.chat) === oldId) {
                    forkOf.chat = newId;
                    const nextSize = jsonBytes(story.chat);
                    const delta = nextSize - (story.size || 0);
                    story.size = nextSize;
                    applyDelta(user, story, delta);
                    changed = true;
                }
                if (changed) {
                    story.version++;
                    story.lastTouched = Date.now();
                    updated++;
                }
            }
            return updated;
        },
        /** Every user's Tries, so tidy-up doesn't delete a picture one of them still shows. */
        all: () => [...users.values()].flatMap(stories => [...stories.values()]),
        drop(user, file, avatar) {
            const k = storyKey(user, avatar, file);
            const stories = users.get(user);
            if (!stories) return false;
            const story = stories.get(k);
            if (story) {
                applyDelta(user, story, -(story._totalBytes || 0));
                closeTryVoices(story);
                for (const bytes of story.pictures.values()) bytes.fill(0);
                story.pictures.clear();
                story.books.clear();
                story.shared.clear();
                story.originals.clear();
                story.bookRevisions.clear();
                story._bookBytes?.clear();
                story._originalBytes?.clear();
                story._sharedBytes?.clear();
                story.tokenCache?.clear();
                story.chat = null;
                story.size = 0;
            }
            const removed = stories.delete(k);
            if (stories.size === 0) users.delete(user);
            return removed;
        },
        evictUser(user) {
            const owner = String(user || '');
            const stories = users.get(owner);
            if (!stories) {
                userBytes.delete(owner);
                return 0;
            }
            let count = 0;
            for (const story of [...stories.values()]) {
                this.drop(owner, story.file, story.avatar);
                count++;
            }
            users.delete(owner);
            userBytes.delete(owner);
            return count;
        },
        touch(story, now = Date.now()) {
            if (story) story.lastTouched = now;
        },
        /** Reaps forgotten idle Tries whose last activity exceeded idleTtlMs (never reaps busy Tries). */
        reapExpired({ now = Date.now(), ttlMs = cfg.idleTtlMs, isBusy = () => false } = {}) {
            if (!(ttlMs > 0)) return [];
            const reaped = [];
            for (const [user, stories] of users.entries()) {
                for (const story of [...stories.values()]) {
                    const last = story.lastTouched || story.created || 0;
                    if (now - last < ttlMs) continue;
                    if (isBusy(user, story)) continue;
                    const info = { user, file: story.file, avatar: story.avatar, id: story.id };
                    this.drop(user, story.file, story.avatar);
                    reaped.push(info);
                }
            }
            return reaped;
        },
        putPicture(user, story, name, bytes) {
            if (bytes.length > cfg.pictureBytes) throw new Error('Picture too big');
            const prevBytes = story.pictures.get(name)?.length || 0;
            const delta = bytes.length - prevBytes;
            assertWithinBudget(user, delta, 'Tries are holding too many pictures: keep or discard one first');
            story.pictures.set(name, bytes);
            applyDelta(user, story, delta);
            story.lastTouched = Date.now();
            return pictureUrl(story, name);
        },
        deletePicture(user, story, name) {
            if (!story?.pictures?.has(name)) return false;
            const buf = story.pictures.get(name);
            const size = buf?.length || 0;
            buf?.fill?.(0);
            story.pictures.delete(name);
            applyDelta(user, story, -size);
            story.lastTouched = Date.now();
            return true;
        },
        /** Saves a story, enforcing integrity and the whole container's memory budget. */
        saveChat(user, story, lines, force = false) {
            if (!Array.isArray(lines)) throw new Error('The request\'s body.chat is not an array.');
            const incoming = lines[0]?.chat_metadata?.integrity;
            const held = story.chat?.[0]?.chat_metadata?.integrity;
            if (!force && incoming && held && incoming !== held) return false;
            const size = jsonBytes(lines);
            const delta = size - (story.size || 0);
            assertWithinBudget(user, delta, 'Tries are holding too much story text: keep or discard one first');
            story.chat = lines;
            story.size = size;
            applyDelta(user, story, delta);
            story.version++;
            story.lastTouched = Date.now();
            return true;
        },
        readShared(user, story, name, load) {
            story.lastTouched = Date.now();
            if (story.shared.has(name)) return story.shared.get(name).data;
            if (!story.originals.has(name)) {
                const base = load();
                if (!base?.entries) return null;
                const sz = jsonBytes(base);
                assertWithinBudget(user, sz, 'Story Card memory limit');
                story.originals.set(name, base);
                story._originalBytes.set(name, sz);
                applyDelta(user, story, sz);
            }
            return story.originals.get(name);
        },
        /** Holds a Try's own or shared lorebook without touching the host's copy. */
        putBook(user, story, name, data, { shared = false, base = null } = {}) {
            if (shared) {
                const prevEntry = story.shared.get(name);
                const prevSharedBytes = story._sharedBytes.get(name) || 0;
                const origBytes = story._originalBytes.get(name) || 0;
                const original = story.originals.get(name);
                const nextEntry = { base: prevEntry?.base ?? original ?? base, data };
                const nextSharedBytes = jsonBytes(nextEntry.data) + jsonBytes(nextEntry.base);
                const delta = nextSharedBytes - prevSharedBytes - origBytes;
                assertWithinBudget(user, delta, 'Tries are holding too many Story Cards: keep or discard one first');
                story.originals.delete(name);
                story._originalBytes.delete(name);
                story.shared.set(name, nextEntry);
                story._sharedBytes.set(name, nextSharedBytes);
                applyDelta(user, story, delta);
            } else {
                const prevBytes = story._bookBytes.get(name) || 0;
                const nextBytes = jsonBytes(data);
                const delta = nextBytes - prevBytes;
                assertWithinBudget(user, delta, 'Tries are holding too many Story Cards: keep or discard one first');
                story.books.set(name, data);
                story._bookBytes.set(name, nextBytes);
                applyDelta(user, story, delta);
            }
            story.bookRevisions.set(name, (story.bookRevisions.get(name) || 0) + 1);
            story.lastTouched = Date.now();
            return true;
        },
        get globalBytes() { return globalBytes; },
        bytesFor: (user) => totalFor(user),
    };
}

const pictureUrl = (story, name) => `${MEMORY_PICTURE_PREFIX}${story.id}/${name}`;

/** Projects an in-memory Try story into its 9-field public metadata summary. */
export function summarizeTry(s) {
    return {
        file: s.file,
        avatar: s.avatar,
        parent: s.parent,
        book: s.book,
        character: s.character,
        shared: [...s.shared.keys()],
        id: s.id,
        saved: !!s.chat,
        localOnly: Boolean(s.localOnly),
    };
}

/** What /chat-stamp reports for a file, for a story held here. */
export function chatStamp(story, withKeys = false) {
    const out = { exists: !!story.chat, stamp: `memory:${story.version}`, size: story.size || 0, mtime: story.created };
    if (withKeys) out.keys = (story.chat || []).slice(1).map(m => ({ d: String(m?.send_date ?? ''), u: !!m?.is_user, s: Array.isArray(m?.swipes) ? m.swipes.length : 1 }));
    return out;
}

/**
 * Keep: writes the story out as an ordinary story file, with its Story Cards copy and the pictures it still shows, and
 * points the pictures' addresses at the saved files. Pictures first and the story last, so a story file never shows a
 * picture that isn't there. Never writes over an existing story or book. Returns what was written.
 */
export function persist(story, { chatsDir, worldsDir, imagesDir, userRoot, sanitize, isPathUnderParent, title, replacements = [], receipt }) {
    if (!story.chat) throw new Error('Nothing saved in this try yet');
    const avatarFolder = sanitize(String(story.avatar || '').replace(/\.png$/i, '')).trim();
    const safeChatFile = sanitize(`${story.file}.jsonl`).trim();
    if (!avatarFolder || !safeChatFile) throw new Error('Bad story name');
    const chatPath = path.join(chatsDir, avatarFolder, safeChatFile);
    if (!isPathUnderParent(chatsDir, chatPath)) throw new Error('Bad story name');
    if (fs.existsSync(chatPath)) throw new Error('A story with this name already exists');
    const bookData = story.book ? story.books.get(story.book) : null;
    const bookPath = bookData ? path.join(worldsDir, sanitize(`${story.book}.json`)) : '';
    if (bookPath && (!isPathUnderParent(worldsDir, bookPath) || fs.existsSync(bookPath))) throw new Error('A Story Cards book with this name already exists');
    if (story.book && !bookData) throw new Error('The private Story Cards copy is missing');
    let text = JSON.stringify({ chat: story.chat, book: bookData });
    const files = [];
    const folder = sanitize(String(story.character || '').trim()) || 'Depart'; // the folder its pictures would have gone to (the paint route's)
    let pictures = 0;
    for (const [name, bytes] of story.pictures) {
        const from = pictureUrl(story, name);
        if (!text.includes(from)) continue; // deleted or replaced while trying: not kept
        const file = path.join(imagesDir, folder, name);
        if (!isPathUnderParent(imagesDir, file)) throw new Error('Bad picture name');
        files.push([file, bytes]);
        text = text.split(from).join(JSON.stringify(`user/images/${folder}/${name}`).slice(1, -1));
        pictures++;
    }
    if (MEMORY_URL_RE.test(text)) throw new Error('A private picture is missing. Remove it or paint it again before keeping.');
    if (STAGED_URL_RE.test(text)) throw new Error('An unkept staged picture cannot be published.');
    const kept = JSON.parse(text);
    const meta = kept.chat[0]?.chat_metadata?.depart;
    if (story.isolated && (!meta?.forkOf?.temporary || meta.tryId !== story.id || !title)) throw new Error('This Try changed. Reopen it before keeping.');
    if (meta?.forkOf?.temporary) {
        delete meta.forkOf.temporary;
        meta.forkOf.keptAt = Date.now();
        if (receipt) meta.forkOf.keepReceipt = receipt;
        if (title) meta.title = title;
    }
    if (meta) {
        delete meta.tryId;
        delete meta.tryPictureCards;
    }
    files.push(...keptVoiceFiles(story, userRoot, kept.chat[0]?.chat_metadata));
    if (bookPath) files.push([bookPath, JSON.stringify(kept.book, null, 4)]);
    for (const { file, data, expected } of replacements) {
        const repText = typeof data === 'string' ? data : (Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? ''));
        if (MEMORY_URL_RE.test(repText)) throw new Error('A private picture cannot be shared.');
        if (STAGED_URL_RE.test(repText)) throw new Error('An unkept staged picture cannot be published.');
        files.push([file, data, expected]);
    }
    files.push([chatPath, kept.chat.map(line => JSON.stringify(line)).join('\n')]);
    publish(userRoot || path.dirname(chatsDir), files);
    return { pictures, book: !!bookPath };
}
