/**
 * Story Cards Books (/api/books/*) and
 * Per-Story World Rules & Reusable Local Packs (/api/depart/world-rules/*).
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeMkdirSync } from '../platform.mjs';
import { storyStamp } from '../storage-core.mjs';
import { createStoryCatalog } from '../story-catalog.mjs';
import { isPathUnderParent, atomicWriteFileSync } from '../util.mjs';
import { slugifyId } from '../../shared/lib/text.js';
import {
    ID_RE, normalizeWorldRules, resolveStoryWorldRules, summarizeWorldRules,
} from '../../shared/lib/world-rules.js';
import { tenantContext } from '../relay/tenant.mjs';
import { listStorybookAnchors, listAccentAnchors } from '../relay/voice/anchors.mjs';
import { listPresetIds } from '../relay/voice/presets.mjs';
import {
    TRY_BOOK_RE, TRY_CHAT_RE, assertSafeExistingPath, storyFileName,
    resolveChatPath, resolveBookPath, readHeaderSync, containsTryMarker,
    isPlainObject, sendRouteError,
} from '../story-files.mjs';

const PACKS_TRY_POLICY = { tryStatus: 403, tryError: 'Cannot modify reusable packs while inside a Try.' };

function packsDir(dirs) {
    return path.join(dirs.root, 'depart-world-rules');
}

function sanitizePackId(raw, fallbackName = '') {
    const seed = slugifyId(raw || fallbackName || '', { maxLen: 48 });
    return ID_RE.test(seed) ? seed : '';
}

function resolvePackPath(dirs, packId, { mustExist = false } = {}) {
    const clean = sanitizePackId(packId);
    if (!clean) throw Object.assign(new Error('Invalid pack ID.'), { status: 400 });
    const dir = packsDir(dirs);
    const file = path.join(dir, `${clean}.json`);
    if (!isPathUnderParent(dir, file)) throw Object.assign(new Error('Invalid pack path.'), { status: 400 });
    assertSafeExistingPath(dir, file, {
        expect: 'file',
        label: mustExist ? 'saved World Rules pack' : 'pack path',
        mustExist,
        notFoundStatus: 404,
        invalidStatus: 403,
    });
    return { id: clean, dir, file };
}

function summarizePack(id, rules, extra = {}) {
    const archetypes = rules.voiceArchetypes?.archetypes || [];
    return {
        id,
        name: rules.name,
        tags: summarizeWorldRules(rules),
        archetypeCount: archetypes.length,
        subtypeCount: archetypes.reduce((n, a) => n + (a.subtypes?.length || 0), 0),
        scenarioCount: (rules.scenarios || []).length,
        cardCount: (rules.starterCards || []).length,
        ...extra,
    };
}

function listSavedPacks(dirs) {
    const dir = packsDir(dirs);
    if (!dirs?.root || !fs.existsSync(dir)) return [];
    const packs = [];
    for (const entry of fs.readdirSync(dir).sort()) {
        if (!entry.endsWith('.json')) continue;
        const id = entry.slice(0, -5);
        if (!ID_RE.test(id)) continue;
        const full = path.join(dir, entry);
        if (!isPathUnderParent(dir, full)) continue;
        try {
            const st = assertSafeExistingPath(dir, full, { expect: 'file', label: 'pack path', invalidStatus: 403 });
            if (!st) continue;
            const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
            const rules = normalizeWorldRules({ ...parsed, id, enabled: true });
            if (!rules.enabled) continue;
            packs.push(summarizePack(id, rules, {
                scenarios: (rules.scenarios || []).map(s => ({ ...s, packId: id, packName: rules.name })),
                updatedAt: Math.trunc(st.mtimeMs),
            }));
        } catch { /* skip unreadable pack */ }
    }
    return packs;
}

export function registerWorldsRoutes(router, { tts = {}, catalog = null, eventBus = null } = {}) {
    const storyCatalog = catalog || createStoryCatalog();
    /* -------------------------------------------------------------- */
    /* Story Cards Books (/api/books/*)                               */
    /* -------------------------------------------------------------- */
    router.post('/books/list', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            if (!fs.existsSync(dirs.worlds)) return res.json([]);
            const names = fs.readdirSync(dirs.worlds)
                .filter(f => f.endsWith('.json'))
                .map(f => f.slice(0, -5))
                .sort((a, b) => a.localeCompare(b));
            return res.json(names);
        } catch (err) {
            return sendRouteError(res, err, 'Could not list Story Cards books', 500);
        }
    });

    router.post('/books/get', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const { file } = resolveBookPath(dirs, req.body?.name);
            if (!fs.existsSync(file)) return res.json({ entries: {} });
            const stamp = storyStamp(file);
            if (stamp) res.set('X-Depart-Book-Stamp', stamp);
            return res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
        } catch (err) {
            return sendRouteError(res, err, 'Could not load Story Cards book', 500);
        }
    });

    router.post('/books/edit', (req, res) => {
        try {
            const dirs = req.user.directories;
            const { safe, file } = resolveBookPath(dirs, req.body?.name);
            if (TRY_BOOK_RE.test(safe) && !fs.existsSync(file)) return res.status(409).json({ error: 'Cannot save a Try Story Cards copy to disk.' });
            const data = req.body?.data;
            if (!isPlainObject(data) || !isPlainObject(data.entries)) {
                return res.status(400).json({ error: 'Invalid Story Cards book payload' });
            }
            if (containsTryMarker(data)) {
                return res.status(409).json({ error: 'Cannot save Try memory references in a saved book.' });
            }
            const expectedStamp = req.headers['x-depart-book-stamp'] || '';
            if (expectedStamp) {
                const current = storyStamp(file);
                if (current && current !== expectedStamp) {
                    return res.status(409).json({ error: 'Book changed on another device', stamp: current });
                }
            }
            atomicWriteFileSync(file, JSON.stringify(data, null, 2));
            catalog?.refreshBook(dirs, safe);
            const stamp = storyStamp(file);
            if (stamp) res.set('X-Depart-Book-Stamp', stamp);
            const userHandle = tenantContext(req).user;
            eventBus?.publish('book-saved', { action: 'save', ...(stamp && stamp !== 'missing' ? { stamp } : {}) }, { userHandle });
            return res.json({ ok: true, stamp });
        } catch (err) {
            return sendRouteError(res, err, 'Could not save Story Cards book', 500);
        }
    });

    /* -------------------------------------------------------------- */
    /* Per-Story World Rules & Reusable Local Packs                   */
    /* -------------------------------------------------------------- */
    router.get('/depart/world-rules/sources', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const packs = listSavedPacks(dirs);
            const stories = storyCatalog.listWorldRulesSources(dirs);
            const anchors = [...new Set([...listStorybookAnchors(tts.storybookDir), ...listAccentAnchors(tts.accentsDir)])];
            const dramaticPresets = listPresetIds(tts.presetsDir);
            return res.json({ packs, stories, anchors, dramaticPresets });
        } catch (err) {
            return sendRouteError(res, err, 'Could not list World Rules', 500);
        }
    });

    router.post('/depart/world-rules/import', { allowTry: true }, (req, res) => {
        try {
            const dirs = req.user.directories;
            const b = req.body || {};
            if (b.packId) {
                const { id, file } = resolvePackPath(dirs, b.packId, { mustExist: true });
                const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
                const rules = normalizeWorldRules({ ...parsed, id, enabled: true });
                return res.json({ ok: true, rules, tags: summarizeWorldRules(rules) });
            }
            if (!b.sourceAvatar || !b.sourceFile) {
                return res.status(400).json({ error: 'Specify a source story or saved pack.' });
            }
            const cleanFile = storyFileName(b.sourceFile);
            const filePath = resolveChatPath(dirs, b.sourceAvatar, cleanFile);
            if (!fs.existsSync(filePath)) {
                if (TRY_CHAT_RE.test(cleanFile)) {
                    return res.status(403).json({ error: 'Cannot import rules from a private Try.' });
                }
                return res.status(404).json({ error: 'Source story not found.' });
            }
            const header = readHeaderSync(filePath);
            const cm = header?.chat_metadata || {};
            const dep = cm.depart || {};
            if (dep.tryId || dep.forkOf?.temporary) {
                return res.status(403).json({ error: 'Cannot import rules from a private Try.' });
            }
            const resolved = resolveStoryWorldRules({ meta: cm });
            if (!resolved.enabled) {
                return res.status(404).json({ error: 'That story has no World Rules to import.' });
            }
            const { _source: _ignored, ...clean } = resolved;
            const rules = normalizeWorldRules(clean);
            return res.json({ ok: true, rules, tags: summarizeWorldRules(rules) });
        } catch (err) {
            return sendRouteError(res, err, 'Could not import World Rules', 400);
        }
    });

    router.post('/depart/world-rules/packs', PACKS_TRY_POLICY, (req, res) => {
        try {
            const dirs = req.user.directories;
            const b = req.body || {};
            if (b.tryId) {
                return res.status(403).json({ error: 'Cannot save reusable packs while inside a Try.' });
            }
            const raw = b.rules || b.pack;
            if (!isPlainObject(raw)) {
                return res.status(400).json({ error: 'Missing World Rules payload.' });
            }
            if (containsTryMarker(raw)) {
                return res.status(409).json({ error: 'Blocked Try reference in World Rules pack.' });
            }
            const requestedId = sanitizePackId(b.id || raw.id, raw.name);
            if (!requestedId || requestedId === 'default') {
                return res.status(400).json({ error: 'Give this pack a valid name (letters or numbers).' });
            }
            const rules = normalizeWorldRules({ ...raw, id: requestedId, enabled: true });
            const { id, dir, file } = resolvePackPath(dirs, requestedId);
            safeMkdirSync(dir, { mode: 0o700 });
            atomicWriteFileSync(file, JSON.stringify(rules, null, 2) + '\n', { mode: 0o600 });
            const userHandle = tenantContext(req).user;
            eventBus?.publish('book-saved', { action: 'save' }, { userHandle });
            return res.json({ ok: true, pack: summarizePack(id, rules, { rules }) });
        } catch (err) {
            return sendRouteError(res, err, 'Could not save World Rules pack', 400);
        }
    });

    router.delete('/depart/world-rules/packs/:id', PACKS_TRY_POLICY, (req, res) => {
        try {
            const dirs = req.user.directories;
            const { id, file } = resolvePackPath(dirs, req.params.id, { mustExist: true });
            fs.unlinkSync(file);
            const userHandle = tenantContext(req).user;
            eventBus?.publish('book-saved', { action: 'delete' }, { userHandle });
            return res.json({ ok: true, id });
        } catch (err) {
            return sendRouteError(res, err, 'Could not delete World Rules pack', 400);
        }
    });
}
