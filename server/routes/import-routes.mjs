/**
 * Native Importer & Optional Importers Add-on Routes (/api/import/*, /api/addons/importers/*).
 *
 * Depart core owns:
 *  - Native `.jsonl` stories, Depart/SillyTavern Story Cards `.json`, V2/V3 `.png` character cards
 *  - Official optional Importers Add-on lifecycle (`status`, `ui.js`, admin-only `install` & `remove`)
 *  - All disk security boundaries (Try HTTP 409, `containsTryMarker`, never-overwrite naming, atomic `commitFiles`)
 *
 * External format parsing (AI Dungeon, NovelAI, KoboldAI / KoboldAI Lite, ZIP, MessagePack)
 * lives strictly inside the optional `depart-importers` add-on and NEVER touches disk.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
    storyStamp, storySaved, checkStoryWrite, StoryConflict,
} from '../storage-core.mjs';
import { createStoryCatalog } from '../story-catalog.mjs';
import { commitFiles } from '../commit-files.mjs';
import {
    safeFileName, atomicWriteFileSync, isPngBuffer, readPngTextChunks, readPngCard, writePngCard,
} from '../util.mjs';
import {
    TRY_BOOK_RE, TRY_CHAT_RE,
    charFolder, storyFileName,
    resolveChatPath, resolveBookPath, resolveCharPath,
    serializeJsonl, containsTryMarker,
    isPlainObject, sendRouteError,
} from '../story-files.mjs';
import { tenantContext } from '../relay/tenant.mjs';
import { DEFAULT_UPDATE_REPO_URL, PublicUpdateError } from '../updater.mjs';
import {
    getImportersAddonStatus,
    installImportersAddon,
    loadImportersAddon,
    removeImportersAddon,
    resolveImportersUiFile,
} from '../addons.mjs';

const MAX_IMPORT_SUFFIX = 1000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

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

function stripUnsafeKeys(obj, depth = 0) {
    if (!isPlainObject(obj) || depth > 4) return obj;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        out[k] = isPlainObject(v) ? stripUnsafeKeys(v, depth + 1) : v;
    }
    return out;
}

function ensureCharacterCardExists(dirs, avatar, charCardCache) {
    try {
        const charName = charFolder(avatar) || 'Depart Narrator';
        const { file: charPath } = resolveCharPath(dirs, `${charName}.png`);
        if (!fs.existsSync(charPath)) {
            atomicWriteFileSync(charPath, writePngCard({ name: charName, description: 'Interactive fiction narrator.' }));
            charCardCache?.delete?.(charPath);
        }
    } catch { /* non-fatal */ }
}

function sendAddonError(res, err, fallback, defaultStatus = 400) {
    if (err instanceof PublicUpdateError || err?.isPublic) {
        const status = Number.isInteger(err.statusCode) ? err.statusCode : defaultStatus;
        return res.status(status).json({ error: err.message || fallback });
    }
    return sendRouteError(res, err, fallback, err?.status || defaultStatus);
}

export function registerImportRoutes(router, {
    state,
    storyEvents = null,
    catalog = null,
    eventBus = null,
    defaultPlayerName = 'Traveler',
    requireAdmin = null,
    projectRoot = '',
    getConfig = null,
    addonFetch = null,
}) {
    const { charCardCache } = state;
    const storyCatalog = catalog || createStoryCatalog();
    const publishEvent = eventBus ? (type, payload, opts) => eventBus.publish(type, payload, opts) : null;
    const adminGuard = typeof requireAdmin === 'function'
        ? requireAdmin
        : (_req, res, next) => next();

    const resolveDefaultPlayer = (req) => {
        const userHandle = tenantContext(req).user;
        return typeof defaultPlayerName === 'function' ? defaultPlayerName(userHandle) : (defaultPlayerName || 'Traveler');
    };

    function commitImportedStory(dirs, avatar, filePath, lines) {
        let toWrite = lines;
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
                            depart: { ...dep, forkOf: { ...forkOf, parentIntegrity } },
                        },
                    },
                    ...lines.slice(1),
                ];
            }
        }
        const serialized = serializeJsonl(toWrite);
        checkStoryWrite(filePath, toWrite, serialized);
        atomicWriteFileSync(filePath, serialized);
        storyCatalog.indexStoryFromLines(dirs, avatar, filePath, toWrite, serialized);
        storySaved(filePath, toWrite, storyEvents);
        return storyStamp(filePath);
    }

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
                if (!isPlainObject(item)) return res.status(400).json({ error: 'Each JSONL line must be a JSON object' });
                parsed.push(item);
            }
            if (!parsed.length) return res.status(400).json({ error: 'No JSONL entries found' });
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
            const stamp = commitImportedStory(dirs, avatar, filePath, parsed);
            ensureCharacterCardExists(dirs, avatar, charCardCache);
            publishEvent?.('story-saved', { action: 'import', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle: tenantContext(req).user });
            return res.json({ ok: true, file_name: `${targetName}.jsonl`, stamp, count: Math.max(0, parsed.length - 1) });
        } catch (err) {
            if (err instanceof StoryConflict) return res.status(409).json({ error: err.message });
            return sendRouteError(res, err, 'Could not import story', 400);
        }
    });

    router.post('/import/book', async (req, res) => {
        try {
            const dirs = req.user.directories;
            let bookToSave = null;
            let format = 'depart';
            let warnings = [];

            const addon = projectRoot ? await loadImportersAddon(projectRoot).catch(() => null) : null;
            if (addon && typeof addon.convertStandaloneBook === 'function') {
                const converted = addon.convertStandaloneBook(req.body?.data, { makeSpeakerId: () => crypto.randomUUID() });
                if (converted) {
                    bookToSave = converted.book;
                    warnings = converted.warnings || [];
                    format = converted.format || 'external';
                }
            }

            if (!bookToSave) {
                const rawData = typeof req.body?.data === 'string'
                    ? JSON.parse(String(req.body.data).replace(/^\uFEFF/, ''))
                    : req.body?.data;
                if (!isPlainObject(rawData) || !isPlainObject(rawData.entries)) {
                    return res.status(400).json({ error: 'Invalid Story Cards JSON (expected { entries: { ... } }; install the optional Importers add-on for AI Dungeon, NovelAI, or KoboldAI formats).' });
                }
                bookToSave = { ...stripUnsafeKeys(rawData), entries: stripUnsafeKeys(rawData.entries) };
            }

            if (containsTryMarker(bookToSave)) {
                return res.status(409).json({ error: 'Refusing to import a book containing Try memory references.' });
            }
            const { safe: baseName } = resolveBookPath(dirs, req.body?.name || `Imported Book ${Date.now()}`);
            if (TRY_BOOK_RE.test(baseName)) return res.status(409).json({ error: 'Invalid book name.' });
            const { name: targetName, resolved: target } = resolveUniqueImportTarget(
                baseName,
                n => resolveBookPath(dirs, n),
                { overwrite: Boolean(req.body?.overwrite), label: 'book' },
            );
            atomicWriteFileSync(target.file, JSON.stringify(bookToSave, null, 2));
            storyCatalog.refreshBook(dirs, targetName);
            const stamp = storyStamp(target.file);
            publishEvent?.('book-saved', { action: 'import', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle: tenantContext(req).user });
            return res.json({
                ok: true,
                name: targetName,
                entries: Object.keys(bookToSave.entries).length,
                stamp,
                format,
                ...(warnings.length ? { warnings } : {}),
            });
        } catch (err) {
            return sendAddonError(res, err, 'Could not import Story Cards book', 400);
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
            if (containsTryMarker(card)) return res.status(409).json({ error: 'Refusing to import a character card containing Try memory references.' });
            const base = safeFileName(String(req.body?.file_name || card.name).replace(/\.png$/i, ''));
            const { resolved: target } = resolveUniqueImportTarget(
                base,
                n => resolveCharPath(dirs, n),
                { overwrite: Boolean(req.body?.overwrite), label: 'character' },
            );
            atomicWriteFileSync(target.file, writePngCard(card, buf));
            return res.json({ ok: true, avatar: target.avatar, name: card.name });
        } catch (err) {
            return sendRouteError(res, err, 'Could not import character card', 400);
        }
    });

    /* -------------------------------------------------------------- */
    /* Optional Importers Add-on Lifecycle (/api/addons/importers/*)  */
    /* -------------------------------------------------------------- */
    router.get('/addons/importers/status', { allowTry: true }, (req, res) => {
        const status = projectRoot
            ? getImportersAddonStatus(projectRoot)
            : { id: 'importers', installed: false, version: '', formats: [] };
        return res.json({
            ok: true,
            ...status,
            canManage: req.user?.profile?.role === 'admin',
        });
    });

    router.get('/addons/importers/ui.js', { allowTry: true }, (_req, res) => {
        const uiFile = projectRoot ? resolveImportersUiFile(projectRoot) : null;
        if (!uiFile) return res.status(404).type('text/plain').send('Importers add-on is not installed.');
        try {
            res.set('Content-Type', 'application/javascript; charset=utf-8');
            return res.send(fs.readFileSync(uiFile, 'utf8'));
        } catch {
            return res.status(404).type('text/plain').send('Importers add-on UI unavailable.');
        }
    });

    router.post('/addons/importers/install', adminGuard, async (_req, res) => {
        try {
            if (!projectRoot) return res.status(500).json({ error: 'Add-on directory is not configured.' });
            const cfg = typeof getConfig === 'function' ? getConfig() : null;
            const repoUrl = cfg?.update?.repoUrl || DEFAULT_UPDATE_REPO_URL;
            const status = await installImportersAddon(projectRoot, {
                repoUrl,
                ...(addonFetch ? { fetchImpl: addonFetch } : {}),
            });
            return res.json({ ok: true, ...status, canManage: true });
        } catch (err) {
            return sendAddonError(res, err, 'Could not download Importers add-on from GitHub.', 502);
        }
    });

    router.delete('/addons/importers', adminGuard, (_req, res) => {
        try {
            if (!projectRoot) return res.status(500).json({ error: 'Add-on directory is not configured.' });
            const status = removeImportersAddon(projectRoot);
            return res.json({ ok: true, ...status, canManage: true });
        } catch (err) {
            return sendAddonError(res, err, 'Could not remove Importers add-on.', 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Stateless External Importer (/api/import/external/*)           */
    /* Delegates parsing to installed add-on; core owns all disk I/O  */
    /* -------------------------------------------------------------- */
    async function requireLoadedAddon(res) {
        const addon = projectRoot ? await loadImportersAddon(projectRoot) : null;
        if (!addon) {
            res.status(404).json({ error: 'External Importers add-on is not installed. Download it first in Stories -> Import.', code: 'addon-not-installed' });
            return null;
        }
        return addon;
    }

    router.post('/import/external/preview', async (req, res) => {
        try {
            const addon = await requireLoadedAddon(res);
            if (!addon) return;
            const bundle = addon.inspectUpload({
                fileName: req.body?.fileName || req.body?.file_name || 'upload.json',
                text: req.body?.text,
                contentBase64: req.body?.contentBase64,
                isPngBuffer,
                readPngTextChunks,
            });
            return res.json({
                ok: true,
                source: bundle.source,
                kind: bundle.kind,
                fileName: bundle.fileName,
                items: bundle.summaries,
                skippedBinaryCount: bundle.skippedBinaryCount || 0,
                warnings: bundle.warnings || [],
                limits: {
                    maxBatchItems: addon.LIMITS?.maxBatchItems || 25,
                    maxCardsPerBook: addon.LIMITS?.maxCardsPerBook || 1000,
                    maxPassagesPerStory: addon.LIMITS?.maxPassagesPerStory || 10000,
                },
            });
        } catch (err) {
            return sendAddonError(res, err, 'Could not inspect import file', 400);
        }
    });

    router.post('/import/external/commit', async (req, res) => {
        try {
            const addon = await requireLoadedAddon(res);
            if (!addon) return;

            const dirs = req.user.directories;
            const avatar = String(req.body?.avatar_url || 'Depart Narrator.png').trim() || 'Depart Narrator.png';
            const narratorName = charFolder(avatar) || 'Depart Narrator';
            const fallbackPlayer = resolveDefaultPlayer(req);

            const bundle = addon.inspectUpload({
                fileName: req.body?.fileName || req.body?.file_name || 'upload.json',
                text: req.body?.text,
                contentBase64: req.body?.contentBase64,
                isPngBuffer,
                readPngTextChunks,
            });

            const maxBatch = addon.LIMITS?.maxBatchItems || 25;
            const rawSelections = Array.isArray(req.body?.selections) && req.body.selections.length
                ? req.body.selections
                : [{ itemIndex: 0 }];
            if (rawSelections.length > maxBatch) {
                return res.status(400).json({ error: `Import at most ${maxBatch} items at once.` });
            }

            const stories = [];
            const books = [];
            const warnings = [...(bundle.warnings || [])];
            let createdAnyStory = false;
            let createdAnyBook = false;
            let lastStoryStamp = '';
            let lastBookStamp = '';
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();

            for (const rawSel of rawSelections) {
                const sel = isPlainObject(rawSel) ? rawSel : {};
                const idx = Number.isInteger(sel.itemIndex) ? sel.itemIndex : 0;
                const item = bundle.items[idx];
                if (!item) return res.status(400).json({ error: `Selected import item #${idx} does not exist.` });

                const artifact = addon.buildCommitItem(item, {
                    title: typeof sel.title === 'string' ? sel.title : '',
                    bookName: typeof sel.bookName === 'string' ? sel.bookName : '',
                    playerName: String(sel.playerName || fallbackPlayer).trim() || fallbackPlayer,
                    narratorName,
                    optionPath: typeof sel.optionPath === 'string' ? sel.optionPath : '',
                    placeholderValues: isPlainObject(sel.placeholderValues) ? sel.placeholderValues : null,
                    includeCharCreator: sel.includeCharCreator === true ? true : (sel.includeCharCreator === false ? false : 'auto'),
                    includeScriptCards: Boolean(sel.includeScriptCards),
                    aiInstructionsMode: sel.aiInstructionsMode === 'essentials' ? 'essentials' : 'skip',
                    includeMemoryBank: Boolean(sel.includeMemoryBank),
                    includeInstructions: sel.includeInstructions !== false,
                    includePersonalNotes: Boolean(sel.includePersonalNotes),
                    makeIntegrity: () => crypto.randomUUID(),
                    makeSpeakerId: () => crypto.randomUUID(),
                    nowIso,
                    nowMs,
                });

                if (artifact.kind === 'story-cards') {
                    if (containsTryMarker(artifact.book)) return res.status(409).json({ error: 'Refusing to import Story Cards containing Try memory references.' });
                    const { safe: baseBook } = resolveBookPath(dirs, artifact.bookName || `Imported Story Cards ${nowMs}`);
                    if (TRY_BOOK_RE.test(baseBook)) return res.status(409).json({ error: 'Invalid Story Cards book name.' });
                    const { name: targetBookName, resolved: targetBook } = resolveUniqueImportTarget(
                        baseBook, n => resolveBookPath(dirs, n), { overwrite: false, label: 'book' },
                    );
                    commitFiles(dirs.root, [{ op: 'write', to: targetBook.file, data: JSON.stringify(artifact.book, null, 2) }]);
                    storyCatalog.refreshBook(dirs, targetBookName);
                    lastBookStamp = storyStamp(targetBook.file);
                    createdAnyBook = true;
                    books.push({ name: targetBookName, entries: Object.keys(artifact.book.entries).length });
                    warnings.push(...(artifact.warnings || []));
                    continue;
                }

                if (containsTryMarker(artifact.lines) || (artifact.book && containsTryMarker(artifact.book))) {
                    return res.status(409).json({ error: 'Refusing to import story containing Try memory references.' });
                }
                const baseStoryName = storyFileName(artifact.title || `Imported Story ${nowMs}`);
                if (TRY_CHAT_RE.test(baseStoryName)) return res.status(409).json({ error: 'Reserved Try filename.' });
                const { name: targetStoryName, resolved: storyPath } = resolveUniqueImportTarget(
                    baseStoryName, n => resolveChatPath(dirs, avatar, n), { overwrite: false, label: 'story' },
                );

                const ops = [];
                let targetBookName = '';
                let targetBookFile = '';
                if (artifact.book && Object.keys(artifact.book.entries).length > 0) {
                    const { safe: baseBook } = resolveBookPath(dirs, `Chat Book ${targetStoryName}`);
                    if (TRY_BOOK_RE.test(baseBook)) return res.status(409).json({ error: 'Invalid Story Cards book name.' });
                    const uniqueBook = resolveUniqueImportTarget(baseBook, n => resolveBookPath(dirs, n), { overwrite: false, label: 'book' });
                    targetBookName = uniqueBook.name;
                    targetBookFile = uniqueBook.resolved.file;
                    artifact.lines[0].chat_metadata.book = targetBookName;
                    ops.push({ op: 'write', to: targetBookFile, data: JSON.stringify(artifact.book, null, 2) });
                }

                const serialized = serializeJsonl(artifact.lines);
                checkStoryWrite(storyPath, artifact.lines, serialized);
                ops.push({ op: 'write', to: storyPath, data: serialized });
                commitFiles(dirs.root, ops);

                if (targetBookName) {
                    storyCatalog.refreshBook(dirs, targetBookName);
                    lastBookStamp = storyStamp(targetBookFile);
                    createdAnyBook = true;
                }
                storyCatalog.indexStoryFromLines(dirs, avatar, storyPath, artifact.lines, serialized);
                storySaved(storyPath, artifact.lines, storyEvents);
                lastStoryStamp = storyStamp(storyPath);
                createdAnyStory = true;
                stories.push({
                    avatar,
                    file: targetStoryName,
                    file_name: `${targetStoryName}.jsonl`,
                    title: artifact.title,
                    passages: Math.max(0, artifact.lines.length - 1),
                    bookName: targetBookName,
                    cards: targetBookName ? Object.keys(artifact.book.entries).length : 0,
                });
                warnings.push(...(artifact.warnings || []));
            }

            if (createdAnyStory) ensureCharacterCardExists(dirs, avatar, charCardCache);
            const userHandle = tenantContext(req).user;
            if (createdAnyStory) publishEvent?.('story-saved', { action: 'import', ...(lastStoryStamp && lastStoryStamp !== 'missing' ? { stamp: lastStoryStamp } : {}) }, { userHandle });
            if (createdAnyBook) publishEvent?.('book-saved', { action: 'import', ...(lastBookStamp && lastBookStamp !== 'missing' ? { stamp: lastBookStamp } : {}) }, { userHandle });

            return res.json({ ok: true, source: bundle.source, stories, books, warnings: [...new Set(warnings)] });
        } catch (err) {
            if (err instanceof StoryConflict) return res.status(409).json({ error: err.message });
            return sendAddonError(res, err, 'Could not import file', 400);
        }
    });
}
