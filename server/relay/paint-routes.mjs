/**
 * Depart Relay: scene painting, in-RAM candidate staging, and image model discovery routes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import { safeMkdirSync } from '../platform.mjs';
import { isPathUnderParent, isSafeRegularFileUnderSync } from '../util.mjs';
import { assertSafeExistingPath, tryResolveChatPath, safeErrMsg } from '../story-files.mjs';
import { MEDIA_SANDBOX_CSP } from '../middleware/security.mjs';
import { MEMORY_PICTURE_PREFIX } from './memory.mjs';
import { readHeader } from './cleanup.mjs';
import { sanitizePaintItem } from './painter.mjs';
import { detectImageExtension } from './painter-http.mjs';
import { TENANT_LIMITS, tenantContext } from './tenant.mjs';
import { resolveStoryWorldRules } from '../../shared/lib/world-rules.js';
import { REF_TAG_RE } from '../../shared/lib/pictures.js';
import { STAGED_PICTURE_PREFIX, STAGED_FILE_RE } from '../../shared/lib/constants.js';

const SAFE_LORAS_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}\.json$/i;
const SAFE_LORA_POSE_KEY_RE = /^ref_[a-z0-9][a-z0-9_-]{0,59}$/i;
const MAX_LORAS_FILE_BYTES = 512 * 1024;
const MAX_LORAS_ENTRIES = 256;
const MAX_LORA_ENTRY_KEYS = 32;
const STAGED_MAX_ITEMS_PER_USER = 24;
const STAGED_MAX_BYTES_PER_USER = 64 * 1024 * 1024;
const STAGED_IDLE_TTL_MS = 15 * 60 * 1000;
const STAGED_REAP_INTERVAL_MS = 60 * 1000;

function hfHubCacheDir() {
    const expand = (p) => {
        const s = String(p || '').trim();
        if (!s) return '';
        if (s === '~') return os.homedir();
        if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
        return s;
    };
    const explicit = expand(process.env.HF_HUB_CACHE);
    if (explicit) return explicit;
    const hfHome = expand(process.env.HF_HOME);
    if (hfHome) return path.join(hfHome, 'hub');
    const xdg = expand(process.env.XDG_CACHE_HOME);
    if (xdg) return path.join(xdg, 'huggingface', 'hub');
    return path.join(os.homedir(), '.cache', 'huggingface', 'hub');
}

function hasHfSnapshotTransformer(repoFolder) {
    const snapshotsDir = path.join(hfHubCacheDir(), repoFolder, 'snapshots');
    let entries;
    try { entries = fs.readdirSync(snapshotsDir, { withFileTypes: true }); } catch { return false; }
    for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.')) continue;
        try {
            if (fs.existsSync(path.join(snapshotsDir, ent.name, 'transformer'))) return true;
        } catch { /* ignore */ }
    }
    return false;
}

function detectAutoRefCapabilities(provider) {
    if (provider !== 'mflux') return { autoSupportsRefs: false, autoMaxRefs: 0 };
    if (hasHfSnapshotTransformer('models--Qwen--Qwen-Image-2.1-Turbo')) {
        return { autoSupportsRefs: true, autoMaxRefs: 6 };
    }
    if (hasHfSnapshotTransformer('models--black-forest-labs--FLUX.2-klein-4B')) {
        return { autoSupportsRefs: true, autoMaxRefs: 4 };
    }
    return { autoSupportsRefs: false, autoMaxRefs: 0 };
}

function readLoraChars(modelPath, lorasFile) {
    const cleanFile = typeof lorasFile === 'string' ? lorasFile.trim() : '';
    if (!cleanFile || !SAFE_LORAS_FILE_RE.test(cleanFile)) return [];
    const cleanModel = typeof modelPath === 'string' ? modelPath.trim() : '';
    if (!cleanModel) return [];
    const baseDir = path.dirname(cleanModel.replace(/[\\/]+$/, ''));
    const fullPath = path.join(baseDir, path.basename(cleanFile));
    if (!isSafeRegularFileUnderSync(baseDir, fullPath)) return [];
    let stat;
    try {
        stat = fs.lstatSync(fullPath);
    } catch {
        return [];
    }
    if (!stat.isFile() || stat.size > MAX_LORAS_FILE_BYTES) return [];
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {
        return [];
    }
    if (!Array.isArray(raw)) return [];
    const exists = (p) => typeof p === 'string' && p.trim().length > 0 && fs.existsSync(p);
    const cleanField = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '');
    const out = [];
    for (const r of raw.slice(0, MAX_LORAS_ENTRIES)) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
        const trigger = cleanField(r.trigger);
        if (!trigger) continue;
        const hasRef = exists(r.ref);
        const hasLora = exists(r.path);
        const refOnly = Boolean(r.ref_only);
        const refAlways = Boolean(r.ref_always);
        if (!hasLora && !(hasRef && (refOnly || refAlways))) continue;
        const poseKeys = [];
        for (const [k, v] of Object.entries(r).slice(0, MAX_LORA_ENTRY_KEYS)) {
            if (SAFE_LORA_POSE_KEY_RE.test(k) && k !== 'ref_only' && k !== 'ref_always' && exists(v)) {
                poseKeys.push(k);
            }
        }
        out.push({
            name: cleanField(r.name),
            trigger,
            hasRef,
            addonFirst: Boolean(r.addon_first),
            refAlways,
            refOnly,
            poseKeys,
        });
    }
    return out;
}

function extractStagedFile(rawUrl) {
    const clean = String(rawUrl || '').trim().replace(/^\/+/, '');
    if (!clean.startsWith(STAGED_PICTURE_PREFIX)) return '';
    const file = clean.slice(STAGED_PICTURE_PREFIX.length);
    return STAGED_FILE_RE.test(file) ? file : '';
}

export function picturesOnTheirWay(painter, file, storyText, avatar, user) {
    return (painter?.jobsFor(file, { avatar, user }) || []).some((id) => {
        const status = painter.status(id, user);
        if (!status?.endedAt) return !!status;
        return Date.now() - status.endedAt < 20000 && status.results.some(r => !storyText.includes(r.url));
    });
}

export function registerPaintRoutes(router, { painter, engine, memory, userKey, matchesTry, staleTry, eviction = null, stagedOptions = {} }) {
    const maxItems = Number.isInteger(stagedOptions.maxItems) && stagedOptions.maxItems > 0
        ? stagedOptions.maxItems
        : STAGED_MAX_ITEMS_PER_USER;
    const maxBytes = Number.isInteger(stagedOptions.maxBytes) && stagedOptions.maxBytes > 0
        ? stagedOptions.maxBytes
        : STAGED_MAX_BYTES_PER_USER;
    const idleTtlMs = Number.isInteger(stagedOptions.idleTtlMs) && stagedOptions.idleTtlMs > 0
        ? stagedOptions.idleTtlMs
        : STAGED_IDLE_TTL_MS;

    const stagedPictures = new Map(); // user -> Map(file -> { bytes, name, character, createdAt, lastTouched })

    function reapStagedForUser(owner, now = Date.now()) {
        const userMap = stagedPictures.get(owner);
        if (!userMap) return 0;
        let reaped = 0;
        for (const [file, entry] of [...userMap.entries()]) {
            const last = entry.lastTouched || entry.createdAt || 0;
            if (now - last >= idleTtlMs) {
                entry.bytes.fill(0);
                userMap.delete(file);
                reaped++;
            }
        }
        if (userMap.size === 0) stagedPictures.delete(owner);
        return reaped;
    }

    function reapStaged(now = Date.now()) {
        let total = 0;
        for (const owner of [...stagedPictures.keys()]) {
            total += reapStagedForUser(owner, now);
        }
        return total;
    }

    function clearStagedForUser(user) {
        const owner = String(user || '');
        const userMap = stagedPictures.get(owner);
        if (!userMap) return 0;
        let count = 0;
        for (const entry of userMap.values()) {
            entry.bytes.fill(0);
            count++;
        }
        userMap.clear();
        stagedPictures.delete(owner);
        return count;
    }

    let stagedReapTimer = setInterval(() => {
        try { reapStaged(); } catch { /* non-fatal */ }
    }, Math.min(STAGED_REAP_INTERVAL_MS, Math.max(50, idleTtlMs)));
    stagedReapTimer.unref?.();

    function clearAllStaged() {
        clearInterval(stagedReapTimer);
        stagedReapTimer = null;
        for (const owner of [...stagedPictures.keys()]) {
            clearStagedForUser(owner);
        }
    }

    eviction?.onEvictUser?.(clearStagedForUser);
    painter?.onEvictUser?.(clearStagedForUser);
    painter?.onClose?.(clearAllStaged);

    function putStagedPicture(user, { bytes, name, character }) {
        const owner = String(user || '');
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
        if (!buf.length || buf.length > maxBytes) {
            throw new Error('Staged picture exceeds size limit.');
        }
        const now = Date.now();
        reapStagedForUser(owner, now);
        let userMap = stagedPictures.get(owner);
        if (!userMap) {
            userMap = new Map();
            stagedPictures.set(owner, userMap);
        }
        let totalBytes = 0;
        for (const item of userMap.values()) totalBytes += item.bytes.length;
        while (userMap.size >= maxItems || (totalBytes + buf.length) > maxBytes) {
            const oldest = userMap.entries().next().value;
            if (!oldest) break;
            const [oldFile, oldEntry] = oldest;
            totalBytes -= oldEntry.bytes.length;
            oldEntry.bytes.fill(0);
            userMap.delete(oldFile);
        }
        const ext = detectImageExtension(buf) || 'jpg';
        const file = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
        userMap.set(file, {
            bytes: buf,
            name: String(name || `depart-${now}.${ext}`),
            character: sanitize(String(character || '').trim()) || 'Depart',
            createdAt: now,
            lastTouched: now,
        });
        return `${STAGED_PICTURE_PREFIX}${file}`;
    }

    function getStagedEntry(user, file, { touch = true, now = Date.now() } = {}) {
        const owner = String(user || '');
        const userMap = stagedPictures.get(owner);
        if (!userMap) return null;
        const entry = userMap.get(file);
        if (!entry) return null;
        const last = entry.lastTouched || entry.createdAt || 0;
        if (now - last >= idleTtlMs) {
            entry.bytes.fill(0);
            userMap.delete(file);
            if (userMap.size === 0) stagedPictures.delete(owner);
            return null;
        }
        if (touch) entry.lastTouched = now;
        return entry;
    }

    function discardStagedUrls(user, urls) {
        const owner = String(user || '');
        const userMap = stagedPictures.get(owner);
        if (!userMap || !Array.isArray(urls)) return 0;
        let discarded = 0;
        for (const rawUrl of urls) {
            const file = extractStagedFile(rawUrl);
            if (!file) continue;
            const entry = userMap.get(file);
            if (!entry) continue;
            entry.bytes.fill(0);
            userMap.delete(file);
            discarded++;
        }
        if (userMap.size === 0) stagedPictures.delete(owner);
        return discarded;
    }

    async function referencePicture(url, dirs, user, owner) {
        if (url.startsWith(MEMORY_PICTURE_PREFIX)) {
            const [id, name] = url.slice(MEMORY_PICTURE_PREFIX.length).split('/');
            return owner && owner.id === id && memory.byId(user, id) === owner ? owner.pictures.get(name) || null : null;
        }
        const stagedFile = extractStagedFile(url);
        if (stagedFile) {
            if (owner) return null;
            const entry = getStagedEntry(user, stagedFile);
            return entry ? entry.bytes : null;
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
        const provider = painter?.provider || 'none';
        const { autoSupportsRefs, autoMaxRefs } = detectAutoRefCapabilities(provider);
        const rawLorasFile = typeof request.query?.lorasFile === 'string' ? request.query.lorasFile.trim() : '';
        const loraChars = rawLorasFile ? readLoraChars(painter?.model || '', rawLorasFile) : [];
        response.json({
            available: problems.length === 0,
            problems: isAdmin ? problems : (problems.length ? ['Painting is currently unavailable on this host.'] : []),
            door: isAdmin ? (engine?.door || null) : (engine?.door ? { listening: engine.door.listening, holding: engine.door.holding } : null),
            busy: !!painter?.busy,
            provider,
            autoSupportsRefs,
            autoMaxRefs,
            loraChars,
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
        const ephemeral = request.body?.ephemeral === true;
        if (ephemeral && (held || request.headers['x-depart-try'] === '1' || Boolean(request.body?.tryId))) {
            return response.status(409).json({ error: 'Staged painting is disabled during a Try.' });
        }
        const storyFile = tryResolveChatPath(dirs, avatar, chat);
        if (!held && (!storyFile || !fs.existsSync(storyFile))) {
            return response.status(409).json({ error: 'Reopen the story before painting.' });
        }
        const save = held
            ? (name, bytes) => {
                if (memory.get(user, chat, avatar) !== held) throw new Error('The try was discarded');
                return memory.putPicture(user, held, name, bytes);
            }
            : (ephemeral
                ? (name, bytes) => {
                    if (!fs.existsSync(storyFile)) throw new Error('The story was deleted');
                    return putStagedPicture(user, { bytes, name, character });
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
                });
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

    router.get('/paint/staged/:file', (request, response) => {
        const file = String(request.params.file || '');
        if (!STAGED_FILE_RE.test(file)) return response.sendStatus(404);
        const entry = getStagedEntry(userKey(request), file);
        if (!entry) return response.sendStatus(404);
        const ext = detectImageExtension(entry.bytes);
        const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');
        response.set({
            'Content-Type': mime,
            'Cache-Control': 'no-store',
            'Content-Security-Policy': MEDIA_SANDBOX_CSP,
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        });
        response.removeHeader('ETag');
        response.end(entry.bytes);
    });

    router.post('/paint/staged/commit', (request, response) => {
        const user = userKey(request);
        const tryChat = typeof request.body?.chat === 'string' && request.body.chat
            ? memory.get(user, request.body.chat, request.body?.avatar !== undefined ? String(request.body.avatar) : undefined)
            : null;
        if (request.headers['x-depart-try'] === '1' || Boolean(request.body?.tryId) || Boolean(tryChat)) {
            return response.status(409).json({ error: 'Cannot commit staged pictures during a Try.' });
        }
        const dirs = request.user?.directories;
        if (!dirs?.userImages) return response.status(400).json({ error: 'No image folder' });
        if (!Array.isArray(request.body?.keepUrls)) {
            return response.status(400).json({ error: 'keepUrls must be an array' });
        }
        const keepUrls = [...new Set(request.body.keepUrls.map(u => String(u || '').trim()).filter(Boolean))].slice(0, maxItems);
        const discardUrls = Array.isArray(request.body?.discardUrls)
            ? request.body.discardUrls.map(u => String(u || '').trim()).filter(Boolean)
            : [];

        const plan = [];
        const reservedTargets = new Set();
        for (const rawUrl of keepUrls) {
            const file = extractStagedFile(rawUrl);
            const entry = file ? getStagedEntry(user, file, { touch: false }) : null;
            if (!entry) {
                return response.status(404).json({ error: 'Staged picture not found or expired.' });
            }
            const character = sanitize(String(entry.character || '').trim()) || 'Depart';
            const dir = path.join(dirs.userImages, character);
            if (!isPathUnderParent(dirs.userImages, dir)) {
                return response.status(400).json({ error: 'Invalid image folder' });
            }
            try {
                assertSafeExistingPath(dirs.userImages, dir, { expect: 'dir', label: 'image folder' });
            } catch {
                return response.status(400).json({ error: 'Invalid image folder' });
            }
            const ext = detectImageExtension(entry.bytes) || 'jpg';
            const rawName = sanitize(String(entry.name || '')).trim();
            let fileName = rawName
                ? (/\.(?:jpe?g|png|webp)$/i.test(rawName)
                    ? rawName.replace(/\.(?:jpe?g|png|webp)$/i, `.${ext}`)
                    : `${rawName}.${ext}`)
                : `depart-${crypto.randomBytes(8).toString('hex')}.${ext}`;
            let target = path.join(dir, fileName);
            if (reservedTargets.has(target) || fs.existsSync(target)) {
                const stem = fileName.replace(/\.[^.]+$/, '');
                fileName = `${stem}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
                target = path.join(dir, fileName);
            }
            if (!isPathUnderParent(dirs.userImages, target)) {
                return response.status(400).json({ error: 'Invalid image path' });
            }
            reservedTargets.add(target);
            plan.push({ rawUrl, file, entry, character, dir, fileName, target });
        }

        const writtenTargets = [];
        const committed = {};
        try {
            for (const step of plan) {
                safeMkdirSync(step.dir, { mode: 0o700 });
                if (!isSafeRegularFileUnderSync(dirs.userImages, step.dir, { expect: 'dir' })) {
                    throw Object.assign(new Error('Invalid image folder'), { status: 400 });
                }
                fs.writeFileSync(step.target, step.entry.bytes, { flag: 'wx', mode: 0o600 });
                writtenTargets.push(step.target);
                committed[step.rawUrl] = `user/images/${step.character}/${step.fileName}`;
            }
        } catch (error) {
            for (const t of writtenTargets) {
                try { fs.unlinkSync(t); } catch { /* ignore */ }
            }
            return response.status(error?.status || 500).json({ error: safeErrMsg(error, 'Could not save staged picture') });
        }

        discardStagedUrls(user, [...keepUrls, ...discardUrls]);
        response.json({ committed });
    });

    router.post('/paint/staged/discard', (request, response) => {
        const urls = Array.isArray(request.body?.urls) ? request.body.urls : [];
        const discarded = discardStagedUrls(userKey(request), urls);
        response.json({ ok: true, discarded });
    });

    router.get('/paint/status', (request, response) => {
        const status = painter?.status(String(request.query.job || ''), userKey(request));
        if (!status || (status.tryId && status.tryId !== request.query.tryId)) return response.status(404).json({ error: 'No such batch' });
        response.json(status);
    });

    router.post('/paint/cancel', (request, response) => {
        const id = String(request.body?.job || '');
        const user = userKey(request);
        const ok = !!painter?.cancel(id, user);
        const status = painter?.status(id, user);
        response.json({ ok, results: status?.results || [] });
    });

    return { stagedPictures, reapStaged, clearStagedForUser, clearAllStaged };
}
