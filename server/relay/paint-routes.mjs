/**
 * Depart Relay: scene painting & image model discovery routes.
 */
import fs from 'node:fs';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import { safeMkdirSync } from '../platform.mjs';
import { isPathUnderParent, isSafeRegularFileUnderSync } from '../util.mjs';
import { assertSafeExistingPath, tryResolveChatPath, safeErrMsg } from '../story-files.mjs';
import { MEMORY_PICTURE_PREFIX } from './memory.mjs';
import { readHeader } from './cleanup.mjs';
import { sanitizePaintItem } from './painter.mjs';
import { TENANT_LIMITS, tenantContext } from './tenant.mjs';
import { resolveStoryWorldRules } from '../../shared/lib/world-rules.js';
import { REF_TAG_RE } from '../../shared/lib/pictures.js';

export function picturesOnTheirWay(painter, file, storyText, avatar, user) {
    return (painter?.jobsFor(file, { avatar, user }) || []).some((id) => {
        const status = painter.status(id, user);
        if (!status?.endedAt) return !!status;
        return Date.now() - status.endedAt < 20000 && status.results.some(r => !storyText.includes(r.url));
    });
}

export function registerPaintRoutes(router, { painter, engine, memory, userKey, matchesTry, staleTry }) {
    async function referencePicture(url, dirs, user, owner) {
        if (url.startsWith(MEMORY_PICTURE_PREFIX)) {
            const [id, name] = url.slice(MEMORY_PICTURE_PREFIX.length).split('/');
            return owner && owner.id === id && memory.byId(user, id) === owner ? owner.pictures.get(name) || null : null;
        }
        if (!url.startsWith('user/images/') || !dirs?.userImages) return null;
        const file = path.join(dirs.userImages, ...url.slice('user/images/'.length).split('/'));
        if (!isSafeRegularFileUnderSync(dirs.userImages, file)) return null;
        try {
            return await fs.promises.readFile(file);
        } catch {
            return null;
        }
    }

    async function withReferencePictures(items, dirs, user, owner) {
        if (!Array.isArray(items)) return items;
        return Promise.all(items.map(async (item) => {
            const refs = {};
            for (const [, url] of String(item?.prompt || '').matchAll(REF_TAG_RE)) {
                if (refs[url] || Object.keys(refs).length >= TENANT_LIMITS.paintMaxRefs) continue;
                const bytes = await referencePicture(url, dirs, user, owner);
                if (bytes) refs[url] = bytes.toString('base64');
            }
            return { ...item, ref_images: refs };
        }));
    }

    router.get('/image-models', async (_request, response) => {
        try {
            const raw = await painter.listModels();
            const stripPaths = (arr) => (Array.isArray(arr) ? arr : []).map(({ path: _path, ...rest }) => rest);
            response.json({ standard: stripPaths(raw?.standard), nsfw: stripPaths(raw?.nsfw) });
        } catch (error) {
            response.status(500).json({ error: safeErrMsg(error, 'Could not list image models') });
        }
    });

    router.get('/paint/ping', (request, response) => {
        const problems = painter?.problems() || [];
        const { isAdmin } = tenantContext(request);
        response.json({
            available: problems.length === 0,
            problems: isAdmin ? problems : (problems.length ? ['Painting is currently unavailable on this host.'] : []),
            door: isAdmin ? (engine?.door || null) : (engine?.door ? { listening: engine.door.listening, holding: engine.door.holding } : null),
            busy: !!painter?.busy,
        });
    });

    router.post('/paint', async (request, response) => {
        const { role, isAdmin } = tenantContext(request);
        const problems = painter?.problems() || [];
        if (problems.length) {
            return response.status(503).json({
                error: isAdmin ? `Painting isn't available: ${problems.join('; ')}` : 'Painting is currently unavailable on this host.',
            });
        }
        const dirs = request.user?.directories;
        const user = userKey(request);
        const avatar = String(request.body?.avatar || '');
        const chat = String(request.body?.chat || '');
        const character = sanitize(String(request.body?.character || '').trim()) || 'Depart';
        if (!dirs?.userImages) return response.status(400).json({ error: 'No image folder' });
        const dir = path.join(dirs.userImages, character);
        if (!isPathUnderParent(dirs.userImages, dir)) return response.sendStatus(400);
        try {
            assertSafeExistingPath(dirs.userImages, dir, { expect: 'dir', label: 'image folder' });
        } catch {
            return response.sendStatus(400);
        }
        const held = memory.get(user, chat, avatar);
        if (!matchesTry(held, request.body?.tryId)) return staleTry(response);
        const storyFile = tryResolveChatPath(dirs, avatar, chat);
        if (!held && (!storyFile || !fs.existsSync(storyFile))) {
            return response.status(409).json({ error: 'Reopen the story before painting.' });
        }
        const save = held
            ? (name, bytes) => {
                if (memory.get(user, chat, avatar) !== held) throw new Error('The try was discarded');
                return memory.putPicture(user, held, name, bytes);
            }
            : (name, bytes) => {
                if (!fs.existsSync(storyFile)) throw new Error('The story was deleted');
                safeMkdirSync(dir, { mode: 0o700 });
                if (!isSafeRegularFileUnderSync(dirs.userImages, dir, { expect: 'dir' })) {
                    throw new Error('Invalid image folder');
                }
                const target = path.join(dir, name);
                if (!isPathUnderParent(dirs.userImages, target)) throw new Error('Invalid image path');
                fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
                return `user/images/${character}/${name}`;
            };
        try {
            const resolvedStd = painter.resolveModel('standard', request.body?.standardModel);
            const resolvedNsfw = painter.resolveModel('mature', request.body?.nsfwModel);
            const attachModel = (item) => {
                const base = { ...item };
                delete base.image_model;
                const spec = base.slot === 'mature' ? resolvedNsfw : resolvedStd;
                return spec ? { ...base, image_model: spec } : base;
            };
            const rawItems = Array.isArray(request.body?.items)
                ? request.body.items.map(item => attachModel(sanitizePaintItem(item, { forceNoRefs: !!held })))
                : request.body?.items;
            const items = await withReferencePictures(rawItems, dirs, user, held);
            if (memory.get(user, chat, avatar) !== held) return staleTry(response);
            let storyMeta = held ? (held.chat?.[0]?.chat_metadata || {}) : null;
            if (!storyMeta) {
                const hdr = await readHeader(storyFile).catch(() => null);
                storyMeta = hdr?.chat_metadata || {};
            }
            const worldRules = resolveStoryWorldRules({ meta: storyMeta });
            const painterRules = worldRules.enabled ? (worldRules.painter || {}) : {};
            const chosen = items.map(it => it.image_model?.name || (it.slot === 'mature' ? 'Mature default' : 'Auto'));
            if (!held) console.info(`[depart-relay] Paint request: ${chosen.join(', ')}`);
            response.json({ job: painter.start({ user, role, avatar, chat, items, save, tryId: held?.id, painterRules }) });
        } catch (error) {
            response.status(error?.status || 400).json({ error: String(error.message || error) });
        }
    });

    router.get('/paint/status', (request, response) => {
        const status = painter?.status(String(request.query.job || ''), userKey(request));
        if (!status || (status.tryId && status.tryId !== request.query.tryId)) return response.status(404).json({ error: 'No such batch' });
        response.json(status);
    });

    router.post('/paint/cancel', (request, response) => {
        response.json({ ok: !!painter?.cancel(String(request.body?.job || ''), userKey(request)) });
    });
}
