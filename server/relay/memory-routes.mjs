/**
 * Depart Relay: in-memory Try lifecycle, fork deletion, and chat-stamp routes.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import sanitize from 'sanitize-filename';
import { isPathUnderParent, safeUnlinkUnder } from '../util.mjs';
import { storyStamp, moveStory } from '../storage-core.mjs';
import { tryResolveChatPath, resolveBookPath } from '../story-files.mjs';
import { detectImageExtension } from './painter-http.mjs';
import { bookFile, digest, reviewCards } from './card-share.mjs';
import { chatStamp, persist, MEMORY_PICTURE_PREFIX } from './memory.mjs';
import {
    readHeader, deleteForkBackups, paintedPicturesIn,
    deletePaintedPictures, bookBoundToStory,
} from './cleanup.mjs';

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
const fileId = (file) => String(file || '').replace(/\.jsonl$/, '');

function requestAvatar(request) {
    const source = request.body || {};
    const supplied = hasOwn(source, 'avatar_url') || hasOwn(source, 'avatar') || hasOwn(request.query || {}, 'avatar');
    if (!supplied) return undefined;
    return String(source.avatar_url ?? source.avatar ?? request.query?.avatar ?? '');
}

export function registerMemoryRoutes(router, {
    memory,
    voices,
    llm = null,
    userKey,
    matchesTry,
    staleTry,
    stopWorkFor,
    picturesOnTheirWay,
    storyEvents,
    catalog = null,
    eventBus = null,
    version,
}) {
    const publishEvent = (type, payload, opts) => (eventBus?.publish || storyEvents?.publishEvent)?.(type, payload, opts);
    const heldBy = (request, file) => {
        const held = memory.get(userKey(request), fileId(file), requestAvatar(request));
        return matchesTry(held, request.body?.tryId) ? held : null;
    };

    router.get('/chat-stamp', async (request, response) => {
        const avatar = String(request.query.avatar || '');
        const file = String(request.query.file || '');
        const chatsDir = request.user?.directories?.chats;
        if (!avatar || !file || !chatsDir) return response.status(400).json({ error: 'avatar and file are needed' });
        const held = memory.get(userKey(request), file, avatar);
        if (held) return response.json(chatStamp(held, !!request.query.keys));
        const filePath = tryResolveChatPath(request.user.directories, avatar, file);
        if (!filePath) return response.sendStatus(400);
        let stat;
        try {
            stat = await fs.promises.stat(filePath);
        } catch {
            return response.json({ exists: false, stamp: 'missing' });
        }
        const out = { exists: true, stamp: storyStamp(filePath), size: stat.size, mtime: Math.round(stat.mtimeMs) };
        if (request.query.keys) {
            const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
            try {
                out.keys = [];
                let first = true;
                for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
                    if (!line) continue;
                    if (first) { first = false; continue; }
                    try {
                        const m = JSON.parse(line);
                        out.keys.push({ d: String(m.send_date ?? ''), u: !!m.is_user, s: Array.isArray(m.swipes) ? m.swipes.length : 1 });
                    } catch { /* skip damaged line */ }
                }
            } catch { /* stamp only */ } finally {
                stream.destroy();
            }
        }
        response.json(out);
    });

    router.post('/delete-fork', async (request, response) => {
        const avatar = String(request.body?.avatar || '');
        const file = String(request.body?.file || '');
        const dirs = request.user?.directories;
        if (!avatar || !file || !dirs?.chats) return response.status(400).json({ error: 'avatar and file are needed' });
        const held = memory.get(userKey(request), file, avatar);
        if (!matchesTry(held, request.body?.tryId)) return staleTry(response);
        if (held) {
            const heldFork = held.chat?.[0]?.chat_metadata?.depart?.forkOf;
            if (request.body?.temporary === true && heldFork && heldFork.temporary !== true) return response.status(409).json({ error: 'That fork was kept; it is not a try any more' });
            const pictures = held.pictures.size;
            memory.drop(userKey(request), file, avatar);
            const { replies, painting, cleanup } = stopWorkFor(file, null, avatar, userKey(request), held.id);
            if (cleanup && !await cleanup) {
                return response.status(503).json({ discarded: true, error: 'Try removed. The model is locked until private cleanup is verified.' });
            }
            return response.json({ ok: true, memory: true, book: 'none', backups: 0, replies, pictures, painting });
        }
        const filePath = tryResolveChatPath(dirs, avatar, file);
        if (!filePath) return response.sendStatus(400);
        let header;
        try {
            header = await readHeader(filePath);
        } catch (error) {
            return response.status(error.code === 'ENOENT' ? 404 : 400).json({ error: error.code === 'ENOENT' ? 'No such story' : 'Could not read the story' });
        }
        const meta = header?.chat_metadata || {};
        const forkOf = meta.depart?.forkOf;
        if (!forkOf || typeof forkOf !== 'object' || !forkOf.chat) return response.status(403).json({ error: 'Only forks can be deleted this way' });
        if (String(forkOf.chat) === file) return response.status(400).json({ error: 'That is the original' });
        if (request.body?.temporary === true && forkOf.temporary !== true) return response.status(409).json({ error: 'That fork was kept; it is not a try any more' });
        const integrity = typeof meta.integrity === 'string' ? meta.integrity : '';
        const book = typeof meta.book === 'string' ? meta.book : '';
        let painted = new Set();
        try {
            painted = await paintedPicturesIn(filePath);
        } catch { /* proceed with story delete */ }
        try {
            if (!moveStory(dirs, avatar, filePath, null, storyEvents)) throw new Error('Story no longer present');
        } catch (error) {
            console.error('[depart-relay] Could not delete the fork', error);
            return response.status(500).json({ error: 'Could not delete it' });
        }
        const ownerHandle = userKey(request);
        const { replies, painting } = stopWorkFor(file, (urls) => {
            deletePaintedPictures(dirs, urls, { memory, isPathUnderParent, userHandle: ownerHandle })
                .then(n => { if (n) console.log(`[depart-relay] Deleted ${n} picture(s) that finished after their story was deleted`); })
                .catch(() => {});
        }, avatar, ownerHandle);
        let bookResult = 'none';
        if (book && book.startsWith('Chat Book ') && dirs.worlds) {
            try {
                const used = await bookBoundToStory(dirs, book);
                const { file: bookPath } = resolveBookPath(dirs, book);
                if (!used.complete) bookResult = 'kept: a story could not be read';
                else if (used.bound) bookResult = 'kept: another story uses it';
                else if (await safeUnlinkUnder(dirs.worlds, bookPath)) {
                    bookResult = 'deleted';
                }
            } catch (error) {
                console.warn('[depart-relay] The fork\'s Story Cards copy could not be deleted', error.message);
                bookResult = 'kept: could not delete';
            }
        }
        const backups = await deleteForkBackups(dirs.backups, integrity);
        for (const delay of [12000, 30000]) {
            setTimeout(() => {
                deleteForkBackups(dirs.backups, integrity)
                    .then(n => { if (n) console.log(`[depart-relay] Deleted ${n} late backup(s) of a deleted fork`); })
                    .catch(() => {});
            }, delay).unref?.();
        }
        let pictures = 0;
        try {
            pictures = await deletePaintedPictures(dirs, painted, { memory, isPathUnderParent, userHandle: ownerHandle });
        } catch (error) {
            console.warn('[depart-relay] The fork\'s pictures could not be deleted', error.message);
        }
        catalog?.removeStory?.(dirs, filePath);
        if (bookResult === 'deleted' && book) {
            catalog?.refreshBook?.(dirs, book);
        }
        publishEvent('story-saved', { action: 'delete' }, { userHandle: ownerHandle });
        if (bookResult === 'deleted') {
            publishEvent('book-saved', { action: 'delete' }, { userHandle: ownerHandle });
        }
        console.log(`[depart-relay] Deleted ${forkOf.temporary ? 'a try' : 'a fork'} for good: the story, Story Cards copy ${bookResult}, ${backups} backup(s), ${replies} kept repl${replies === 1 ? 'y' : 'ies'}, ${pictures} picture(s)${painting ? `, ${painting} picture batch(es) stopped` : ''}`);
        response.json({ ok: true, book: bookResult, backups, replies, pictures, painting });
    });

    router.post('/memory/create', (request, response) => {
        if (request.body?.isolated !== true || request.body?.protocol !== version) return response.status(409).json({ error: 'Reload Depart before starting a Try.' });
        const avatar = String(request.body?.avatar || '');
        const file = String(request.body?.file || '');
        const chatsDir = request.user?.directories?.chats;
        if (!avatar || !file || !chatsDir) return response.status(400).json({ error: 'avatar and file are needed' });
        const filePath = tryResolveChatPath(request.user.directories, avatar, file);
        if (!filePath) return response.sendStatus(400);
        if (fs.existsSync(filePath)) return response.status(409).json({ error: 'A story with this name already exists', exists: true });
        const tryMode = llm ? llm.effectiveTryMode() : 'local';
        if (tryMode === 'unavailable') {
            return response.status(503).json({
                error: 'No AI engine is configured on this host.',
                code: 'no_engine',
            });
        }
        if (tryMode === 'api-blocked') {
            return response.status(409).json({
                error: 'Tries are disabled while using a remote API. Allow remote Tries in Story Tools -> AI or configure a local model.',
                code: 'remote-tries-blocked',
            });
        }
        const localOnly = llm ? tryMode === 'local' : false;
        try {
            const story = memory.create(userKey(request), {
                file,
                avatar,
                isolated: true,
                localOnly,
                parent: String(request.body?.parent || ''),
                book: String(request.body?.book || ''),
                character: sanitize(String(request.body?.character || '').trim()) || 'Depart',
            });
            response.json({ ok: true, id: story.id, localOnly: Boolean(story.localOnly) });
        } catch (error) {
            response.status(409).json({ error: String(error.message || error) });
        }
    });

    router.get('/memory/list', (request, response) => {
        response.json(memory.list(userKey(request)).map(s => ({
            file: s.file,
            avatar: s.avatar,
            parent: s.parent,
            book: s.book,
            character: s.character,
            shared: [...s.shared.keys()],
            id: s.id,
            saved: !!s.chat,
            localOnly: Boolean(s.localOnly),
        })));
    });

    router.post('/memory/chats/get', (request, response) => {
        const story = heldBy(request, request.body?.file_name);
        if (!story) return response.status(404).json({ error: 'unknown' });
        memory.touch(story);
        response.set('X-Depart-Stamp', chatStamp(story).stamp).json(story.chat || []);
    });

    router.post('/memory/chats/save', (request, response) => {
        const story = heldBy(request, request.body?.file_name);
        if (!story) return response.status(404).json({ error: 'unknown' });
        try {
            const expected = request.body?.expected;
            const meta = request.body?.chat?.[0]?.chat_metadata?.depart;
            if (story.isolated && (!meta?.forkOf?.temporary || meta.tryId !== story.id)) return staleTry(response);
            if ((expected !== undefined || (story.isolated && story.chat)) && expected !== chatStamp(story).stamp) {
                return response.status(409).json({ error: 'This Try changed on another device.' });
            }
            if (!memory.saveChat(userKey(request), story, request.body?.chat, !!request.body?.force)) return response.status(400).json({ error: 'integrity' });
            voices?.saved(story, story.chat);
            response.set('X-Depart-Stamp', chatStamp(story).stamp).json({ ok: true });
        } catch (error) {
            response.status(400).json({ error: String(error.message || error) });
        }
    });

    router.post('/memory/books/get', (request, response) => {
        const name = String(request.body?.name || '');
        const avatar = requestAvatar(request);
        const own = memory.byBook(userKey(request), name, avatar);
        if (own && !matchesTry(own, request.body?.tryId)) return staleTry(response);
        const story = own || heldBy(request, request.body?.file);
        if (!story || !name) return response.sendStatus(404);
        memory.touch(story);
        try {
            const book = own ? own.books.get(name) : memory.readShared(userKey(request), story, name,
                () => JSON.parse(fs.readFileSync(bookFile(request.user.directories, name), 'utf8')));
            if (!book) return response.sendStatus(404);
            response.set('X-Depart-Book', String(story.bookRevisions.get(name) || 0)).json(book);
        } catch (error) {
            response.sendStatus(error.code === 'ENOENT' ? 404 : 409);
        }
    });

    router.post('/memory/books/edit', (request, response) => {
        const name = String(request.body?.name || '');
        if (!name || !request.body?.data?.entries) return response.sendStatus(400);
        const user = userKey(request);
        const own = memory.byBook(user, name, requestAvatar(request));
        const story = own || heldBy(request, request.body?.file);
        if (!story) return response.sendStatus(404);
        if (!matchesTry(story, request.body.tryId)) return staleTry(response);
        const revision = story.bookRevisions.get(name) || 0;
        if ((!own && !story.originals.has(name) && !revision) ||
            ((revision || !own || request.body.expected !== undefined) && request.body.expected !== revision)) {
            return response.status(409).json({ error: 'Story Cards changed. Reopen the Try before editing.' });
        }
        try {
            memory.putBook(user, story, name, request.body.data, { shared: !own });
            response.set('X-Depart-Book', String(story.bookRevisions.get(name))).json({ ok: true });
        } catch {
            response.sendStatus(400);
        }
    });

    router.post('/memory/review', (request, response) => {
        const story = heldBy(request, request.body?.file);
        if (!story || !story.chat || request.body.expected !== chatStamp(story).stamp) return staleTry(response);
        response.json(reviewCards(story, request.user.directories).review);
    });

    router.post('/memory/images/delete', (request, response) => {
        const rawPath = String(request.body?.path || '');
        if (!rawPath.startsWith(MEMORY_PICTURE_PREFIX)) return response.sendStatus(400);
        const parts = rawPath.slice(MEMORY_PICTURE_PREFIX.length).split('/');
        if (parts.length !== 2 || !parts[0] || !parts[1]) return response.sendStatus(400);
        const [id, name] = parts;
        const user = userKey(request);
        const owner = memory.byId(user, id);
        if (!owner || !matchesTry(owner, request.body?.tryId)) return staleTry(response);
        memory.deletePicture(user, owner, name);
        response.sendStatus(200);
    });

    router.post('/memory/keep', async (request, response) => {
        const user = userKey(request);
        const story = heldBy(request, request.body?.file);
        const dirs = request.user?.directories;
        const { tryId, revision, share, resolve, title } = request.body || {};
        const receipt = (avatar, file) => digest(JSON.stringify([user, avatar, fileId(file), tryId, revision, share === true, resolve, title]));
        if (!story) {
            // An interrupted phone may have missed the response after publication.
            // Only an exact retry for this user and story can receive the receipt.
            const avatar = requestAvatar(request);
            const file = fileId(request.body?.file);
            if (dirs?.chats && avatar && file && tryId && revision && sanitize(avatar) === avatar && sanitize(file) === file) {
                const target = tryResolveChatPath(dirs, avatar, file);
                if (target) {
                    const header = await readHeader(target).catch(() => null);
                    const info = header?.chat_metadata?.depart?.forkOf;
                    if (info?.keptAt && info.keepReceipt === receipt(avatar, file)) {
                        return response.json({ ok: true, replay: true, sharing: share === true });
                    }
                }
            }
            return response.status(404).json({ error: 'unknown' });
        }
        if (request.body.checkOnly) return response.json({ ok: false, pending: true });
        if (!dirs?.chats || !dirs?.worlds || !dirs?.userImages) return response.status(400).json({ error: 'No folders' });
        if (story.isolated && request.body?.expected !== chatStamp(story).stamp) return staleTry(response);
        if (story.chat?.[0]?.chat_metadata?.depart?.pendingPictures?.length || picturesOnTheirWay(story.file, JSON.stringify(story.chat || []), story.avatar, user)) {
            return response.status(409).json({ error: 'A picture is still on its way', busy: true });
        }
        try {
            const { review, files, pictureState } = reviewCards(story, dirs);
            const sharing = request.body.share === true;
            if (request.body.revision !== review.revision || request.body.shareBooks ||
                (sharing && (review.blocked || (review.conflicts && request.body.resolve !== 'try')))) {
                return response.status(409).json({ error: 'Cards changed. Review Keep again before sharing.' });
            }
            const kept = persist(story, {
                chatsDir: dirs.chats,
                worldsDir: dirs.worlds,
                imagesDir: dirs.userImages,
                userRoot: dirs.root,
                sanitize,
                isPathUnderParent,
                title: request.body.title,
                receipt: receipt(story.avatar, story.file),
                replacements: sharing ? files : [],
            });
            memory.drop(user, story.file, story.avatar);
            const { cleanup } = stopWorkFor(story.file, null, story.avatar, user, story.id);
            const cleaned = cleanup ? await cleanup : true;
            let stamp = '';
            const keptPath = tryResolveChatPath(dirs, story.avatar, story.file);
            if (keptPath && fs.existsSync(keptPath)) {
                try {
                    catalog?.indexStoryFromDisk?.(dirs, story.avatar, keptPath);
                    const st = storyStamp(keptPath);
                    if (st && st !== 'missing') stamp = st;
                } catch { /* non-fatal */ }
            }
            if (kept.book && story.book) catalog?.refreshBook?.(dirs, story.book);
            if (sharing && Array.isArray(review.books)) {
                for (const bn of review.books) catalog?.refreshBook?.(dirs, bn);
            }
            publishEvent('story-saved', { action: 'keep', ...(stamp ? { stamp } : {}) }, { userHandle: user });
            if (sharing || kept.book) {
                publishEvent('book-saved', { action: 'keep' }, { userHandle: user });
            }
            if (!cleaned) {
                return response.status(503).json({
                    kept: true,
                    ...kept,
                    error: 'Try saved. The model is locked until private cleanup is verified.',
                });
            }
            response.json({
                ok: true,
                ...kept,
                shared: sharing ? review.books : [],
                sharing,
                pictureState: sharing ? pictureState : undefined,
            });
        } catch (error) {
            console.warn('[depart-relay] Keep could not complete', error.code || 'conflict');
            response.status(409).json({ error: 'Could not publish all files. Check space and review the fork again.' });
        }
    });

    router.get('/memory/:id/:name', (request, response) => {
        const bytes = memory.byId(userKey(request), String(request.params.id))?.pictures.get(String(request.params.name));
        if (!bytes) return response.sendStatus(404);
        const ext = detectImageExtension(bytes);
        const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');
        response.set({
            'Content-Type': mime,
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        });
        response.removeHeader('ETag');
        response.end(bytes);
    });
}
