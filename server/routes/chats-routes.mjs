/**
 * Stories (/api/chats/*), Characters (/api/characters/*), Settings (/api/settings/*),
 * Images (/api/images/delete), and Native Importer (/api/import/*).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
    storyStamp, storySaved, checkStoryWrite, moveStory, StoryConflict,
} from '../storage-core.mjs';
import { createStoryCatalog } from '../story-catalog.mjs';
import { safeMkdirSync } from '../platform.mjs';
import {
    isPathUnderParent, isRealPathUnderParent, isSafeRegularFileUnderSync,
    safeFileName, atomicWriteFileSync, readPngCard, writePngCard,
} from '../util.mjs';
import {
    TRY_BOOK_RE, TRY_CHAT_RE, MEMORY_URL_RE,
    assertSafeExistingPath, charFolder, storyFileName,
    resolveChatPath, resolveBookPath, resolveCharPath,
    readJsonlFile, serializeJsonl, containsTryMarker,
    isPlainObject, sendRouteError,
} from '../story-files.mjs';
import { TENANT_LIMITS, tenantContext } from '../relay/tenant.mjs';
import { detectImageExtension } from '../relay/painter-http.mjs';

const MAX_IMPORT_SUFFIX = 1000;

function resolveUniqueImportTarget(baseName, resolveTarget, { overwrite = false, label = 'item' } = {}) {
    let name = baseName;
    let resolved = resolveTarget(name);
    const fileOf = (r) => (typeof r === 'string' ? r : r.file);
    if (!overwrite && fs.existsSync(fileOf(resolved))) {
        for (let n = 2; fs.existsSync(fileOf(resolved)); n++) {
            if (n > MAX_IMPORT_SUFFIX) {
                throw Object.assign(new Error(`Too many duplicate ${label} names.`), { status: 409 });
            }
            name = `${baseName} (${n})`;
            resolved = resolveTarget(name);
        }
    }
    return { name, resolved };
}

function reqStoryRef(req) {
    const b = req.body || {};
    return {
        avatar: b.avatar ?? b.avatar_url ?? '',
        file: b.file ?? b.file_name ?? b.chat ?? '',
    };
}

function displayCharacterName(raw) {
    const clean = String(raw || '').replace(/\.png$/i, '').trim();
    return clean === 'Depart Narrator' ? 'Narrator' : (clean || 'Narrator');
}

export function registerChatsRoutes(router, {
    state,
    getRelay = null,
    storyEvents = null,
    catalog = null,
    eventBus = null,
    defaultPlayerName = 'Traveler',
}) {
    const { lastBackupAt, charCardCache, maybeWriteBackup } = state;
    const storyCatalog = catalog || createStoryCatalog();
    const publishEvent = eventBus ? (type, payload, opts) => eventBus.publish(type, payload, opts) : null;

    function commitStoryLines(dirs, avatar, filePath, lines, {
        expectedStamp = undefined,
        backup = true,
        backfillParentIntegrity = false,
    } = {}) {
        let toWrite = lines;
        if (backfillParentIntegrity) {
            const dep = lines[0]?.chat_metadata?.depart;
            const forkOf = dep?.forkOf;
            if (forkOf && typeof forkOf === 'object' && !forkOf.temporary && !dep?.tryId
                && forkOf.chat && !forkOf.parentIntegrity) {
                const parentIntegrity = storyCatalog.resolveParentIntegrity(dirs, avatar, forkOf);
                if (parentIntegrity) {
                    const h0 = lines[0];
                    toWrite = [
                        {
                            ...h0,
                            chat_metadata: {
                                ...h0.chat_metadata,
                                depart: {
                                    ...dep,
                                    forkOf: { ...forkOf, parentIntegrity },
                                },
                            },
                        },
                        ...lines.slice(1),
                    ];
                }
            }
        }
        const serialized = serializeJsonl(toWrite);
        checkStoryWrite(filePath, toWrite, serialized, expectedStamp);
        if (backup && fs.existsSync(filePath)) maybeWriteBackup(dirs, avatar, filePath);
        atomicWriteFileSync(filePath, serialized);
        storyCatalog.indexStoryFromLines(dirs, avatar, filePath, toWrite, serialized);
        storySaved(filePath, toWrite, storyEvents);
        return storyStamp(filePath);
    }

    function listCharactersSync(dirs) {
        if (!fs.existsSync(dirs.characters)) return [];
        const out = [];
        for (const file of fs.readdirSync(dirs.characters).sort()) {
            if (!file.toLowerCase().endsWith('.png')) continue;
            const full = path.join(dirs.characters, file);
            try {
                const lst = fs.lstatSync(full);
                if (!lst.isFile() || !isRealPathUnderParent(dirs.characters, full)) continue;
                const stamp = storyStamp(full);
                const cached = charCardCache.get(full);
                if (cached && stamp && cached.stamp === stamp) {
                    out.push(cached.card);
                    continue;
                }
                const card = readPngCard(fs.readFileSync(full));
                if (card) {
                    const { _raw, ...pub } = card;
                    const entry = { avatar: file, ...pub };
                    if (stamp) {
                        if (charCardCache.size >= 200) charCardCache.clear();
                        charCardCache.set(full, { stamp, card: entry });
                    }
                    out.push(entry);
                }
            } catch { /* skip unreadable png */ }
        }
        return out;
    }

    async function searchFolderChats(dirs, avatar, query) {
        const folder = path.join(dirs.chats, charFolder(avatar));
        if (!isPathUnderParent(dirs.chats, folder) || !fs.existsSync(folder)) return [];
        try {
            const folderLst = fs.lstatSync(folder);
            if (!folderLst.isDirectory() || !isRealPathUnderParent(dirs.chats, folder)) return [];
        } catch {
            return [];
        }
        const hits = [];
        for (const entry of fs.readdirSync(folder)) {
            if (!entry.endsWith('.jsonl')) continue;
            const filePath = path.join(folder, entry);
            try {
                const fileLst = fs.lstatSync(filePath);
                if (!fileLst.isFile() || !isRealPathUnderParent(dirs.chats, filePath)) continue;
            } catch {
                continue;
            }
            let lineIndex = 0;
            let title = '';
            const stream = fs.createReadStream(filePath, 'utf8');
            const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
            try {
                for await (const line of rl) {
                    if (!line.trim()) continue;
                    try {
                        const obj = JSON.parse(line);
                        if (lineIndex === 0) {
                            title = obj?.chat_metadata?.depart?.title || '';
                        } else if (typeof obj?.mes === 'string') {
                            const idx = obj.mes.toLowerCase().indexOf(query);
                            if (idx >= 0) {
                                const start = Math.max(0, idx - 60);
                                const snippet = obj.mes.slice(start, Math.min(obj.mes.length, idx + query.length + 100));
                                hits.push({
                                    avatar,
                                    file: entry.replace(/\.jsonl$/, ''),
                                    file_name: entry,
                                    title,
                                    mes_index: lineIndex - 1,
                                    snippet,
                                });
                                rl.close();
                                stream.destroy();
                                break;
                            }
                        }
                    } catch { /* ignore malformed line */ }
                    lineIndex++;
                }
            } finally {
                rl.close();
                stream.destroy();
            }
        }
        return hits;
    }

    /* -------------------------------------------------------------- */
    /* Single-Roundtrip Library & Search (/api/stories*)              */
    /* -------------------------------------------------------------- */
    router.get('/stories', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const userHandle = tenantContext(req).user;
            const characters = listCharactersSync(dirs);
            const stories = storyCatalog.listLibraryStories(dirs, characters, displayCharacterName);
            const rawTries = getRelay?.()?.memory?.list(userHandle) || [];
            const tries = rawTries.map(s => ({
                file: s.file,
                avatar: s.avatar,
                parent: s.parent,
                book: s.book,
                character: s.character,
                shared: [...s.shared.keys()],
                id: s.id,
                saved: !!s.chat,
                localOnly: Boolean(s.localOnly),
            }));
            return res.json({ characters, stories, tries });
        } catch (err) {
            return sendRouteError(res, err, 'Could not load stories', 500);
        }
    });

    router.post('/stories/search', { allowTry: true }, async (req, res) => {
        try {
            const dirs = req.user.directories;
            const query = String(req.body?.query || '').trim().toLowerCase();
            if (!query) return res.json([]);
            const { avatar } = reqStoryRef(req);
            const avatars = avatar
                ? [avatar]
                : listCharactersSync(dirs).map(c => c.avatar);
            const hits = [];
            for (const av of avatars) {
                hits.push(...await searchFolderChats(dirs, av, query));
            }
            return res.json(hits);
        } catch (err) {
            return sendRouteError(res, err, 'Could not search stories', err.status || 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Stories (/api/chats/*)                                         */
    /* -------------------------------------------------------------- */
    router.post('/chats/get', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const { avatar, file } = reqStoryRef(req);
            const filePath = resolveChatPath(dirs, avatar, file);
            if (!fs.existsSync(filePath)) return res.json([]);
            const stamp = storyStamp(filePath);
            if (stamp) res.set('X-Depart-Stamp', stamp);
            return res.json(readJsonlFile(filePath));
        } catch (err) {
            return sendRouteError(res, err, 'Could not load story', 500);
        }
    });

    router.post('/chats/save', (req, res) => {
        try {
            const dirs = req.user.directories;
            const chat = req.body?.chat;
            if (!Array.isArray(chat)) return res.status(400).json({ error: 'chat must be an array' });
            if (!chat.every(isPlainObject)) return res.status(400).json({ error: 'Each chat entry must be a JSON object' });
            const { avatar, file } = reqStoryRef(req);
            const filePath = resolveChatPath(dirs, avatar, file);
            const expectedStamp = req.headers['x-depart-if-stamp'] ? String(req.headers['x-depart-if-stamp']) : undefined;
            const stamp = commitStoryLines(dirs, avatar, filePath, chat, {
                expectedStamp,
                backup: true,
                backfillParentIntegrity: true,
            });
            const userHandle = tenantContext(req).user;
            publishEvent?.('story-saved', { action: 'save', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle });
            if (stamp) res.set('X-Depart-Stamp', stamp);
            return res.json({ result: 'ok', stamp });
        } catch (err) {
            if (err instanceof StoryConflict) {
                return res.status(err.status || 409).json({ error: err.message, code: err.code, stamp: err.stamp || '' });
            }
            return sendRouteError(res, err, 'Could not save story', 500);
        }
    });

    router.post('/chats/rename', (req, res) => {
        try {
            const dirs = req.user.directories;
            const { avatar } = reqStoryRef(req);
            const oldName = storyFileName(req.body?.original_file);
            const oldPath = resolveChatPath(dirs, avatar, req.body?.original_file);
            const newName = storyFileName(req.body?.renamed_file);
            if (TRY_CHAT_RE.test(newName)) return res.status(409).json({ error: 'Reserved Try filename.' });
            const newPath = resolveChatPath(dirs, avatar, newName);
            if (!fs.existsSync(oldPath)) return res.status(404).json({ error: 'Story not found' });
            const expectedStamp = req.headers['x-depart-if-stamp'] ? String(req.headers['x-depart-if-stamp']) : undefined;
            if (expectedStamp !== undefined) {
                const currentOldStamp = storyStamp(oldPath);
                if (currentOldStamp !== expectedStamp) {
                    return res.status(409).json({ error: 'This story changed on another device.', stamp: currentOldStamp });
                }
            }
            const sameInode = oldPath !== newPath && fs.existsSync(newPath) && (() => {
                try {
                    const a = fs.statSync(oldPath);
                    const b = fs.statSync(newPath);
                    return a.dev === b.dev && a.ino === b.ino;
                } catch { return false; }
            })();
            if (oldPath !== newPath && fs.existsSync(newPath) && !sameInode) return res.status(409).json({ error: 'Target story already exists' });
            let parentIntegrity = storyCatalog.findByAvatarAndFile(dirs, avatar, oldName)?.integrity || '';
            if (oldPath !== newPath) {
                moveStory(dirs, `${charFolder(avatar)}.png`, oldPath, newPath, storyEvents);
                lastBackupAt.delete(oldPath);
                storyCatalog.removeStory(dirs, oldPath);
            }
            // Keep chat_metadata.depart.title aligned with the renamed story title (index once).
            let indexedRenamed = false;
            try {
                const preTitleStamp = storyStamp(newPath);
                const lines = readJsonlFile(newPath);
                if (!parentIntegrity && typeof lines[0]?.chat_metadata?.integrity === 'string') {
                    parentIntegrity = lines[0].chat_metadata.integrity;
                }
                if (lines.length && isPlainObject(lines[0]) && typeof lines[0].mes !== 'string') {
                    const cm = isPlainObject(lines[0].chat_metadata) ? lines[0].chat_metadata : (lines[0].chat_metadata = {});
                    const dep = isPlainObject(cm.depart) ? cm.depart : (cm.depart = {});
                    const displayTitle = String(req.body?.renamed_file || newName)
                        .replace(/\.jsonl$/i, '')
                        .replace(/[\x00-\x1f\x7f]+/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim()
                        .slice(0, 200) || newName;
                    dep.title = displayTitle;
                    commitStoryLines(dirs, avatar, newPath, lines, { expectedStamp: preTitleStamp });
                    indexedRenamed = true;
                }
            } catch { /* non-fatal: filename rename already succeeded */ }
            if (!indexedRenamed && oldPath !== newPath) {
                storyCatalog.indexStoryFromDisk(dirs, avatar, newPath);
            }
            // Keep child forks' forkOf.chat & forkOf.parentIntegrity aligned via O(1) catalog lookup.
            const userHandle = tenantContext(req).user;
            const updatedForks = {};
            if (oldName !== newName) {
                try {
                    getRelay?.()?.memory?.renameParent?.(userHandle, avatar, oldName, newName);
                } catch { /* non-fatal */ }
                try {
                    const children = storyCatalog.findChildren(dirs, avatar, oldName, parentIntegrity, { sameAvatarOnly: true });
                    for (const child of children) {
                        if (child.file === newName || child.filePath === newPath) continue;
                        try {
                            const childPreStamp = storyStamp(child.filePath);
                            const childLines = readJsonlFile(child.filePath);
                            const dep = childLines[0]?.chat_metadata?.depart;
                            if (dep?.tryId || dep?.forkOf?.temporary) continue;
                            const forkOf = dep?.forkOf;
                            const matchesParent = forkOf && (
                                forkOf.chat === oldName
                                || (parentIntegrity && forkOf.parentIntegrity === parentIntegrity)
                            );
                            if (matchesParent) {
                                forkOf.chat = newName;
                                if (parentIntegrity && !forkOf.parentIntegrity) forkOf.parentIntegrity = parentIntegrity;
                                const childStamp = commitStoryLines(dirs, avatar, child.filePath, childLines, {
                                    expectedStamp: childPreStamp,
                                });
                                if (childStamp) updatedForks[child.file] = childStamp;
                            }
                        } catch { /* skip unreadable sibling */ }
                    }
                } catch { /* non-fatal */ }
            }
            const stamp = storyStamp(newPath);
            publishEvent?.('story-saved', { action: 'rename', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle });
            if (stamp) res.set('X-Depart-Stamp', stamp);
            return res.json({ ok: true, sanitizedFileName: newName, stamp, updatedForks });
        } catch (err) {
            if (err instanceof StoryConflict) {
                return res.status(err.status || 409).json({ error: err.message, code: err.code, stamp: err.stamp || '' });
            }
            return sendRouteError(res, err, 'Could not rename story', 500);
        }
    });

    router.post('/chats/delete', (req, res) => {
        try {
            const dirs = req.user.directories;
            const { avatar, file } = reqStoryRef(req);
            const filePath = resolveChatPath(dirs, avatar, file);
            if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Story not found' });
            const chatBase = storyFileName(file);
            const userHandle = tenantContext(req).user;
            try {
                getRelay?.()?.stopWorkFor?.(chatBase, null, avatar, userHandle);
            } catch { /* non-fatal */ }
            moveStory(dirs, `${charFolder(avatar)}.png`, filePath, null, storyEvents);
            lastBackupAt.delete(filePath);
            storyCatalog.removeStory(dirs, filePath);
            publishEvent?.('story-saved', { action: 'delete' }, { userHandle });
            return res.json({ ok: true });
        } catch (err) {
            return sendRouteError(res, err, 'Could not delete story', 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Characters (/api/characters/*)                                 */
    /* -------------------------------------------------------------- */
    router.post('/characters/get', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const { avatar, file } = resolveCharPath(dirs, reqStoryRef(req).avatar);
            if (!fs.existsSync(file)) return res.status(404).json({ error: 'Character not found' });
            const card = readPngCard(fs.readFileSync(file));
            if (!card) return res.status(404).json({ error: 'Invalid character card' });
            const { _raw, ...pub } = card;
            return res.json({ avatar, ...pub });
        } catch (err) {
            return sendRouteError(res, err, 'Could not load character', err.status || 500);
        }
    });

    router.post('/characters/create', (req, res) => {
        try {
            const dirs = req.user.directories;
            if (containsTryMarker(req.body)) {
                return res.status(409).json({ error: 'Cannot save Try references in a character card.' });
            }
            const name = String(req.body?.name || '').trim();
            if (!name) return res.status(400).json({ error: 'Character name required' });
            const { avatar, file } = resolveCharPath(dirs, name);
            if (fs.existsSync(file)) return res.status(409).json({ error: 'Character already exists', avatar });
            const png = writePngCard({
                name,
                description: String(req.body?.description ?? ''),
                personality: String(req.body?.personality ?? ''),
                scenario: String(req.body?.scenario ?? ''),
                first_mes: String(req.body?.first_mes ?? ''),
                mes_example: String(req.body?.mes_example ?? ''),
                data: {
                    creator_notes: String(req.body?.creator_notes ?? ''),
                    tags: Array.isArray(req.body?.tags) ? req.body.tags : [],
                    extensions: isPlainObject(req.body?.extensions) ? req.body.extensions : {},
                },
            });
            atomicWriteFileSync(file, png);
            return res.json({ ok: true, avatar });
        } catch (err) {
            return sendRouteError(res, err, 'Could not create character', 500);
        }
    });

    router.post('/characters/edit', (req, res) => {
        try {
            const dirs = req.user.directories;
            if (containsTryMarker(req.body)) {
                return res.status(409).json({ error: 'Cannot save Try references in a character card.' });
            }
            const { avatar, file } = resolveCharPath(dirs, req.body?.avatar_url);
            if (!fs.existsSync(file)) return res.status(404).json({ error: 'Character not found' });
            const basePng = fs.readFileSync(file);
            const existing = readPngCard(basePng);
            if (!existing) return res.status(400).json({ error: 'Corrupt character PNG' });
            const patch = req.body || {};
            const merged = {
                ...existing,
                ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
                ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
                ...(patch.personality !== undefined ? { personality: String(patch.personality) } : {}),
                ...(patch.scenario !== undefined ? { scenario: String(patch.scenario) } : {}),
                ...(patch.first_mes !== undefined ? { first_mes: String(patch.first_mes) } : {}),
                ...(patch.chat !== undefined ? { chat: String(patch.chat) } : {}),
                data: {
                    ...existing.data,
                    ...(patch.data && typeof patch.data === 'object' ? patch.data : {}),
                    extensions: {
                        ...(existing.data?.extensions || {}),
                        ...(patch.data?.extensions && typeof patch.data.extensions === 'object' ? patch.data.extensions : {}),
                    },
                },
            };
            atomicWriteFileSync(file, writePngCard(merged, basePng));
            return res.json({ ok: true, avatar });
        } catch (err) {
            return sendRouteError(res, err, 'Could not edit character', 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Settings (/api/settings/*)                                     */
    /* -------------------------------------------------------------- */
    router.post('/settings/get', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const settingsPath = path.join(dirs.root, 'settings.json');
            let settings = {};
            let stamp = '';
            if (assertSafeExistingPath(dirs.root, settingsPath, { expect: 'file', label: 'settings path' })) {
                settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
                stamp = storyStamp(settingsPath);
            }
            const world_names = fs.existsSync(dirs.worlds)
                ? fs.readdirSync(dirs.worlds).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
                : [];
            const userHandle = tenantContext(req).user;
            const playerName = typeof defaultPlayerName === 'function' ? defaultPlayerName(userHandle) : defaultPlayerName;
            return res.json({ settings, stamp, world_names, default_player_name: playerName });
        } catch (err) {
            return sendRouteError(res, err, 'Could not load settings', 500);
        }
    });

    router.post('/settings/save', (req, res) => {
        try {
            const dirs = req.user.directories;
            const settingsPath = path.join(dirs.root, 'settings.json');
            const existingSettings = assertSafeExistingPath(dirs.root, settingsPath, { expect: 'file', label: 'settings path' });
            if (!isPlainObject(req.body)) {
                return res.status(400).json({ error: 'Settings payload must be a JSON object' });
            }
            const incoming = structuredClone(req.body);
            if (containsTryMarker(incoming)) {
                return res.status(409).json({ error: 'Cannot save Try references in settings.' });
            }
            let current = {};
            if (existingSettings) {
                try { current = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { current = {}; }
            }
            const curRev = current?.pictureCardsRevision;
            const hasBase = Object.hasOwn(incoming, 'pictureCardsBaseRevision');
            const baseMatches = hasBase && incoming.pictureCardsBaseRevision === curRev;
            delete incoming.pictureCardsBaseRevision;
            const hasIncomingCards = Object.hasOwn(incoming, 'pictureCards')
                || Object.hasOwn(incoming, 'pictureCardsRemoved')
                || Object.hasOwn(incoming, 'pictureCardsRevision');
            if (curRev !== undefined && hasIncomingCards && !(hasBase && baseMatches)) {
                return res.status(409).json({
                    error: 'Picture Cards changed on another device.',
                    pictureCards: Array.isArray(current.pictureCards) ? current.pictureCards : [],
                    pictureCardsRemoved: Array.isArray(current.pictureCardsRemoved) ? current.pictureCardsRemoved : [],
                    revision: curRev,
                });
            }
            const merged = { ...current, ...incoming };
            atomicWriteFileSync(settingsPath, JSON.stringify(merged, null, 2));
            const stamp = storyStamp(settingsPath);
            const userHandle = tenantContext(req).user;
            publishEvent?.('settings-saved', {
                stamp,
                ...(merged.pictureCardsRevision !== undefined ? { revision: merged.pictureCardsRevision } : {}),
            }, { userHandle });
            return res.json({
                result: 'ok',
                stamp,
                ...(merged.pictureCardsRevision !== undefined ? { revision: merged.pictureCardsRevision } : {}),
            });
        } catch (err) {
            return sendRouteError(res, err, 'Could not save settings', 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Images (/api/images/upload, /api/images/delete)                */
    /* -------------------------------------------------------------- */
    const MAX_UPLOAD_B64_LEN = Math.ceil((TENANT_LIMITS.paintMaxRefBytes * 4) / 3) + 64;
    const DATA_URL_PREFIX_RE = /^data:image\/(?:png|jpe?g|webp);base64,/i;

    router.post('/images/upload', (req, res) => {
        try {
            const dirs = req.user.directories;
            if (!dirs?.userImages) return res.status(400).json({ error: 'No image folder' });
            const rawData = typeof req.body?.data === 'string' ? req.body.data.trim() : '';
            if (!rawData) return res.status(400).json({ error: 'Missing image data' });
            let b64 = rawData;
            if (rawData.startsWith('data:')) {
                if (!DATA_URL_PREFIX_RE.test(rawData)) {
                    return res.status(400).json({ error: 'Unsupported image format (use PNG, JPEG, or WebP).' });
                }
                b64 = rawData.replace(DATA_URL_PREFIX_RE, '');
            }
            if (!b64 || b64.length > MAX_UPLOAD_B64_LEN || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) {
                return res.status(400).json({ error: 'Invalid or oversized image upload (max 12 MB).' });
            }
            const bytes = Buffer.from(b64, 'base64');
            if (bytes.length < 12 || bytes.length > TENANT_LIMITS.paintMaxRefBytes) {
                return res.status(400).json({ error: 'Invalid or oversized image upload (max 12 MB).' });
            }
            const ext = detectImageExtension(bytes);
            if (!ext) {
                return res.status(400).json({ error: 'Unsupported image format (use PNG, JPEG, or WebP).' });
            }
            const rawChar = String(req.body?.character || 'Depart').replace(/\.png$/i, '').trim();
            const folder = safeFileName(rawChar).replace(/\.{2,}/g, '').replace(/^\.+/, '').trim() || 'Depart';
            const dir = path.join(dirs.userImages, folder);
            if (!isPathUnderParent(dirs.userImages, dir)) {
                return res.status(400).json({ error: 'Invalid image folder' });
            }
            assertSafeExistingPath(dirs.userImages, dir, { expect: 'dir', label: 'image folder' });
            safeMkdirSync(dir, { mode: 0o700 });
            if (!isSafeRegularFileUnderSync(dirs.userImages, dir, { expect: 'dir' })) {
                return res.status(400).json({ error: 'Invalid image folder' });
            }
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
            const name = `depart-upload-${stamp}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
            const target = path.join(dir, name);
            if (!isPathUnderParent(dirs.userImages, target)) {
                return res.status(400).json({ error: 'Invalid image path' });
            }
            fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
            return res.json({ ok: true, url: `user/images/${folder}/${name}` });
        } catch (err) {
            return sendRouteError(res, err, 'Could not upload image', 500);
        }
    });

    router.post('/images/delete', async (req, res) => {
        try {
            const dirs = req.user.directories;
            const raw = String(req.body?.path || '').replace(/^\/+/, '');
            if (!raw || MEMORY_URL_RE.test(raw)) return res.status(400).json({ error: 'Invalid image path' });
            const rel = raw.replace(/^user\/images\//, '');
            const full = path.join(dirs.userImages, rel);
            if (!isPathUnderParent(dirs.userImages, full)) return res.status(403).json({ error: 'Path outside images folder' });
            let lst;
            try {
                lst = fs.lstatSync(full);
            } catch {
                return res.json({ ok: true }); // already gone
            }
            if (!lst.isFile() || !isRealPathUnderParent(dirs.userImages, full)) {
                return res.status(403).json({ error: 'Path outside images folder' });
            }
            const canonicalRel = path.relative(dirs.userImages, full).replace(/\\/g, '/');
            const canonicalUrl = `user/images/${canonicalRel}`;
            const userHandle = tenantContext(req).user;
            if (storyCatalog.isImageReferenced(dirs, canonicalUrl, getRelay?.()?.memory || null, userHandle)) {
                return res.json({ ok: true, preserved: true });
            }
            try {
                fs.unlinkSync(full);
            } catch { /* already gone */ }
            return res.json({ ok: true });
        } catch (err) {
            return sendRouteError(res, err, 'Could not delete image', 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Native Importer (/api/import/*)                                */
    /* -------------------------------------------------------------- */
    router.post('/import/story', (req, res) => {
        try {
            const dirs = req.user.directories;
            const avatar = req.body?.avatar_url || 'Depart Narrator.png';
            const rawText = String(req.body?.content || '');
            if (!rawText.trim()) return res.status(400).json({ error: 'Empty story file' });
            const parsed = [];
            for (const line of rawText.split(/\r?\n/)) {
                if (!line.trim()) continue;
                const item = JSON.parse(line);
                if (!isPlainObject(item)) {
                    return res.status(400).json({ error: 'Each JSONL line must be a JSON object' });
                }
                parsed.push(item);
            }
            if (!parsed.length) return res.status(400).json({ error: 'No JSONL entries found' });
            // Normalize external SillyTavern JSONL imports at the import boundary (`world_info` -> `book`).
            const importMeta = parsed[0]?.chat_metadata;
            if (importMeta && typeof importMeta === 'object' && typeof importMeta.world_info === 'string') {
                if (!importMeta.book) importMeta.book = importMeta.world_info;
                delete importMeta.world_info;
            }

            const baseName = storyFileName(req.body?.file_name || `Imported ${Date.now()}`);
            const { name: targetName, resolved: filePath } = resolveUniqueImportTarget(
                baseName,
                n => resolveChatPath(dirs, avatar, n),
                { overwrite: Boolean(req.body?.overwrite), label: 'story' },
            );
            const stamp = commitStoryLines(dirs, avatar, filePath, parsed, {
                backup: false,
                backfillParentIntegrity: true,
            });
            // Ensure the target character card exists so fresh installs immediately see the imported story in Library.
            try {
                const charName = charFolder(avatar) || 'Depart Narrator';
                const { file: charPath } = resolveCharPath(dirs, `${charName}.png`);
                if (!fs.existsSync(charPath)) {
                    const png = writePngCard({ name: charName, description: 'Interactive fiction narrator.' });
                    atomicWriteFileSync(charPath, png);
                    charCardCache.delete(charPath);
                }
            } catch { /* non-fatal */ }
            const userHandle = tenantContext(req).user;
            publishEvent?.('story-saved', { action: 'import', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle });
            return res.json({ ok: true, file_name: `${targetName}.jsonl`, stamp, count: Math.max(0, parsed.length - 1) });
        } catch (err) {
            if (err instanceof StoryConflict) return res.status(409).json({ error: err.message });
            return sendRouteError(res, err, 'Could not import story', 400);
        }
    });

    router.post('/import/book', (req, res) => {
        try {
            const dirs = req.user.directories;
            const rawData = typeof req.body?.data === 'string' ? JSON.parse(req.body.data) : req.body?.data;
            if (!isPlainObject(rawData) || !isPlainObject(rawData.entries)) {
                return res.status(400).json({ error: 'Invalid Story Cards JSON (expected { entries: { ... } })' });
            }
            if (containsTryMarker(rawData)) {
                return res.status(409).json({ error: 'Refusing to import a book containing Try memory references.' });
            }
            const { safe: baseName } = resolveBookPath(dirs, req.body?.name || `Imported Book ${Date.now()}`);
            if (TRY_BOOK_RE.test(baseName)) return res.status(409).json({ error: 'Invalid book name.' });
            const { name: targetName, resolved: target } = resolveUniqueImportTarget(
                baseName,
                n => resolveBookPath(dirs, n),
                { overwrite: Boolean(req.body?.overwrite), label: 'book' },
            );
            atomicWriteFileSync(target.file, JSON.stringify(rawData, null, 2));
            storyCatalog.refreshBook(dirs, targetName);
            const stamp = storyStamp(target.file);
            const userHandle = tenantContext(req).user;
            publishEvent?.('book-saved', { action: 'import', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle });
            return res.json({ ok: true, name: targetName, entries: Object.keys(rawData.entries).length, stamp });
        } catch (err) {
            return sendRouteError(res, err, 'Could not import Story Cards book', 400);
        }
    });

    router.post('/import/character', (req, res) => {
        try {
            const dirs = req.user.directories;
            const b64 = String(req.body?.pngBase64 || '').replace(/^data:image\/png;base64,/, '');
            if (!b64) return res.status(400).json({ error: 'Missing pngBase64 payload' });
            const buf = Buffer.from(b64, 'base64');
            const card = readPngCard(buf);
            if (!card || !card.name) return res.status(400).json({ error: 'PNG does not contain a valid V2/V3 character card' });
            if (containsTryMarker(card)) {
                return res.status(409).json({ error: 'Refusing to import a character card containing Try memory references.' });
            }
            const base = safeFileName(String(req.body?.file_name || card.name).replace(/\.png$/i, ''));
            const { resolved: target } = resolveUniqueImportTarget(
                base,
                n => resolveCharPath(dirs, n),
                { overwrite: Boolean(req.body?.overwrite), label: 'character' },
            );
            // Re-serialize PNG chunks cleanly through IEND to strip any trailing polyglot bytes.
            atomicWriteFileSync(target.file, writePngCard(card, buf));
            return res.json({ ok: true, avatar: target.avatar, name: card.name });
        } catch (err) {
            return sendRouteError(res, err, 'Could not import character card', 400);
        }
    });
}
