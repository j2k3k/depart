/**
 * User-level private voice storage:
 *  - `<userRoot>/depart-voices/player-default.{json,wav}` (user-wide Player Voice default)
 *  - `<userRoot>/depart-voices/library/index.json` + `library/<32-hex-id>.wav` (My Voices)
 *
 * Security guarantees:
 *  - All paths strictly realpath-contained under `<userRoot>/depart-voices` (0700/0600, never web-served).
 *  - Client filenames are completely discarded — server-generated opaque 32-hex IDs only.
 *  - Multi-file writes/updates/deletes use transactional `commitFiles(userRoot, ...)`.
 *  - Quotas enforced from actual `.wav` file sizes on disk (`24` library items, `24 MiB` total/user).
 *  - Read helpers perform ZERO disk mutations so Try sessions can read safely into RAM.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { commitFiles } from '../../commit-files.mjs';
import { isPathUnderParent, isSafeRegularFileUnderSync } from '../../util.mjs';
import { restoreRecipe } from './design.mjs';
import { MAX_UPLOAD_WAV_BYTES, validateWav } from './presets.mjs';

export const MAX_LIBRARY_ITEMS = 24;
const MAX_USER_VOICE_BYTES = 24 * 1024 * 1024;
const HEX32_RE = /^[a-f0-9]{32}$/;

const sha256Text = (str) => createHash('sha256').update(str, 'utf8').digest('hex');

function sanitizeLibraryName(raw) {
    const clean = String(raw || '')
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
    if (!clean) throw Object.assign(new Error('Give this voice a name.'), { status: 400 });
    return clean;
}

export function sanitizeTranscript(raw) {
    return String(raw || '')
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
}

function assertUserRoot(userRoot) {
    if (typeof userRoot !== 'string' || !userRoot.trim()) {
        throw Object.assign(new Error('User storage unavailable'), { status: 403 });
    }
    const root = path.resolve(userRoot);
    const voicesDir = path.join(root, 'depart-voices');
    if (!isPathUnderParent(root, voicesDir)) {
        throw Object.assign(new Error('Invalid storage path'), { status: 403 });
    }
    if (fs.existsSync(voicesDir) && !isSafeRegularFileUnderSync(root, voicesDir, { expect: 'dir' })) {
        throw Object.assign(new Error('Invalid storage directory'), { status: 403 });
    }
    const libDir = path.join(voicesDir, 'library');
    if (fs.existsSync(libDir) && !isSafeRegularFileUnderSync(voicesDir, libDir, { expect: 'dir' })) {
        throw Object.assign(new Error('Invalid library directory'), { status: 403 });
    }
    return {
        root,
        voicesDir,
        libDir,
        playerMeta: path.join(voicesDir, 'player-default.json'),
        playerWav: path.join(voicesDir, 'player-default.wav'),
        libIndex: path.join(libDir, 'index.json'),
    };
}

function readSafeJson(parent, filePath, { allowCorrupt = false } = {}) {
    if (!fs.existsSync(filePath)) return { exists: false, raw: '', data: null, corrupt: false };
    if (!isSafeRegularFileUnderSync(parent, filePath)) {
        throw Object.assign(new Error('Unsafe voice metadata file'), { status: 403 });
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    try {
        return { exists: true, raw, data: JSON.parse(raw), corrupt: false };
    } catch (err) {
        if (allowCorrupt && err instanceof SyntaxError) {
            return { exists: true, raw, data: null, corrupt: true };
        }
        throw err;
    }
}

function readSafeWav(parent, filePath, maxBytes = MAX_UPLOAD_WAV_BYTES) {
    if (!fs.existsSync(filePath)) return null;
    if (!isSafeRegularFileUnderSync(parent, filePath)) {
        throw Object.assign(new Error('Unsafe voice audio file'), { status: 403 });
    }
    const buf = fs.readFileSync(filePath);
    try {
        return validateWav(buf, maxBytes);
    } catch {
        buf.fill(0);
        throw new Error('Corrupt voice audio file');
    }
}

function measureUserVoiceBytes(userRoot) {
    const p = assertUserRoot(userRoot);
    let total = 0;
    if (fs.existsSync(p.playerWav) && isSafeRegularFileUnderSync(p.voicesDir, p.playerWav)) {
        total += Number(fs.lstatSync(p.playerWav).size) || 0;
    }
    if (fs.existsSync(p.libDir) && isSafeRegularFileUnderSync(p.voicesDir, p.libDir, { expect: 'dir' })) {
        for (const entry of fs.readdirSync(p.libDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.wav')) continue;
            const full = path.join(p.libDir, entry.name);
            if (isSafeRegularFileUnderSync(p.libDir, full)) {
                total += Number(fs.lstatSync(full).size) || 0;
            }
        }
    }
    return total;
}

function collectOrphanLibraryWavs(p, keepIds) {
    const ops = [];
    let bytes = 0;
    if (!fs.existsSync(p.libDir) || !isSafeRegularFileUnderSync(p.voicesDir, p.libDir, { expect: 'dir' })) {
        return { ops, bytes };
    }
    for (const entry of fs.readdirSync(p.libDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.wav')) continue;
        const id = entry.name.slice(0, -4);
        if (keepIds.has(id)) continue;
        const full = path.join(p.libDir, entry.name);
        if (isSafeRegularFileUnderSync(p.libDir, full)) {
            bytes += Number(fs.lstatSync(full).size) || 0;
            ops.push({ op: 'delete', from: full });
        }
    }
    return { ops, bytes };
}

function readLibraryIndex(p, { allowCorrupt = false } = {}) {
    const { exists, raw, data, corrupt } = readSafeJson(p.libDir, p.libIndex, { allowCorrupt });
    if (!exists) return { exists: false, sha: '', items: [] };
    if (corrupt || !data || data.version !== 1 || !Array.isArray(data.items)) {
        return { exists: true, sha: sha256Text(raw), items: [] };
    }
    const items = [];
    for (const item of data.items) {
        if (!item || typeof item !== 'object' || !HEX32_RE.test(item.id || '')) continue;
        try {
            const recipe = restoreRecipe(item.recipe);
            items.push({
                id: item.id,
                name: sanitizeLibraryName(item.name || 'Voice'),
                recipe,
                transcript: sanitizeTranscript(item.transcript || ''),
                hasAudio: Boolean(item.hasAudio),
                bytes: Number.isFinite(Number(item.bytes)) ? Math.max(0, Number(item.bytes)) : 0,
                createdAt: Number(item.createdAt) || 0,
            });
        } catch { /* skip corrupt item safely */ }
    }
    return { exists: true, sha: sha256Text(raw), items };
}

function serializeIndex(items) {
    return JSON.stringify({ version: 1, items }, null, 2);
}

/* ================================================================== */
/* User-Wide Player Default                                           */
/* ================================================================== */
export function readPlayerDefault(userRoot, { includeAudio = true } = {}) {
    try {
        const p = assertUserRoot(userRoot);
        const { exists, data } = readSafeJson(p.voicesDir, p.playerMeta);
        if (!exists || !data || data.version !== 1) return null;
        const recipe = restoreRecipe(data.recipe);
        const hasAudio = Boolean(data.hasAudio) && fs.existsSync(p.playerWav);
        const audio = includeAudio && hasAudio ? readSafeWav(p.voicesDir, p.playerWav) : null;
        return {
            recipe,
            transcript: sanitizeTranscript(data.transcript || ''),
            hasAudio,
            updatedAt: Number(data.updatedAt) || 0,
            ...(audio ? { audio } : {}),
        };
    } catch {
        return null;
    }
}

export function savePlayerDefault(userRoot, { recipe, transcript = '', audio = null } = {}) {
    const p = assertUserRoot(userRoot);
    const cleanRecipe = restoreRecipe(recipe);
    const cleanTranscript = sanitizeTranscript(transcript);
    let ownedAudio = null;
    let cleanAudio = null;
    try {
        if (audio != null) {
            const candidate = Buffer.isBuffer(audio) ? audio : (ownedAudio = Buffer.from(audio));
            cleanAudio = validateWav(candidate, MAX_UPLOAD_WAV_BYTES);
        }
        const existingMeta = readSafeJson(p.voicesDir, p.playerMeta, { allowCorrupt: true });
        const existingWavExists = fs.existsSync(p.playerWav) && isSafeRegularFileUnderSync(p.voicesDir, p.playerWav);
        const existingWavBytes = existingWavExists ? (Number(fs.lstatSync(p.playerWav).size) || 0) : 0;
        const totalBytes = measureUserVoiceBytes(userRoot);
        const nextTotal = totalBytes - existingWavBytes + (cleanAudio ? cleanAudio.length : 0);
        if (cleanAudio && nextTotal > MAX_USER_VOICE_BYTES) {
            throw Object.assign(new Error('Voice library storage limit reached (24 MiB).'), { status: 400 });
        }
        const metaPayload = JSON.stringify({
            version: 1,
            recipe: cleanRecipe,
            transcript: cleanTranscript,
            hasAudio: Boolean(cleanAudio),
            updatedAt: Date.now(),
        }, null, 2);

        const ops = [];
        if (cleanAudio) {
            if (existingWavExists) {
                const oldWavBuf = fs.readFileSync(p.playerWav);
                let oldWavSha;
                try {
                    oldWavSha = createHash('sha256').update(oldWavBuf).digest('hex');
                } finally {
                    oldWavBuf.fill(0);
                }
                ops.push({ op: 'replace', to: p.playerWav, data: cleanAudio, expectedSha256: oldWavSha });
            } else {
                ops.push({ op: 'write', to: p.playerWav, data: cleanAudio });
            }
        } else if (existingWavExists) {
            ops.push({ op: 'delete', from: p.playerWav });
        }
        if (existingMeta.exists) {
            ops.push({ op: 'replace', to: p.playerMeta, data: metaPayload, expectedSha256: sha256Text(existingMeta.raw) });
        } else {
            ops.push({ op: 'write', to: p.playerMeta, data: metaPayload });
        }
        commitFiles(p.root, ops, { markerIndex: ops.length - 1 });
        return { recipe: cleanRecipe, transcript: cleanTranscript, hasAudio: Boolean(cleanAudio) };
    } finally {
        ownedAudio?.fill(0);
    }
}

export function deletePlayerDefault(userRoot) {
    const p = assertUserRoot(userRoot);
    const ops = [];
    if (fs.existsSync(p.playerWav) && isSafeRegularFileUnderSync(p.voicesDir, p.playerWav)) {
        ops.push({ op: 'delete', from: p.playerWav });
    }
    if (fs.existsSync(p.playerMeta) && isSafeRegularFileUnderSync(p.voicesDir, p.playerMeta)) {
        ops.push({ op: 'delete', from: p.playerMeta });
    }
    if (ops.length) commitFiles(p.root, ops, { markerIndex: ops.length - 1 });
    return true;
}

/* ================================================================== */
/* User-Level My Voices Library                                       */
/* ================================================================== */
export function listLibrary(userRoot) {
    try {
        const p = assertUserRoot(userRoot);
        return readLibraryIndex(p).items;
    } catch {
        return [];
    }
}

export function readLibraryEntry(userRoot, id, { includeAudio = true } = {}) {
    try {
        if (typeof id !== 'string' || !HEX32_RE.test(id)) return null;
        const p = assertUserRoot(userRoot);
        const { items } = readLibraryIndex(p);
        const hit = items.find(i => i.id === id);
        if (!hit) return null;
        const wavPath = path.join(p.libDir, `${id}.wav`);
        const audio = includeAudio && hit.hasAudio ? readSafeWav(p.libDir, wavPath) : null;
        return { ...hit, ...(audio ? { audio } : {}) };
    } catch {
        return null;
    }
}

export function saveLibraryEntry(userRoot, { name, recipe, transcript = '', audio = null } = {}) {
    const p = assertUserRoot(userRoot);
    const cleanName = sanitizeLibraryName(name);
    const cleanRecipe = restoreRecipe(recipe);
    const cleanTranscript = sanitizeTranscript(transcript);
    let ownedAudio = null;
    let cleanAudio = null;
    try {
        if (audio != null) {
            const candidate = Buffer.isBuffer(audio) ? audio : (ownedAudio = Buffer.from(audio));
            cleanAudio = validateWav(candidate, MAX_UPLOAD_WAV_BYTES);
        }
        const idx = readLibraryIndex(p, { allowCorrupt: true });
        if (idx.items.length >= MAX_LIBRARY_ITEMS) {
            throw Object.assign(new Error(`My Voices library is full (max ${MAX_LIBRARY_ITEMS} voices).`), { status: 400 });
        }
        const keepIds = new Set(idx.items.map(i => i.id));
        const orphans = collectOrphanLibraryWavs(p, keepIds);
        const usedBytes = Math.max(0, measureUserVoiceBytes(userRoot) - orphans.bytes);
        if (cleanAudio && usedBytes + cleanAudio.length > MAX_USER_VOICE_BYTES) {
            throw Object.assign(new Error('My Voices storage limit reached (24 MiB).'), { status: 400 });
        }
        const taken = new Set(idx.items.map(i => String(i.name || '').trim().toLowerCase()));
        let uniqueName = cleanName;
        if (taken.has(uniqueName.toLowerCase())) {
            for (let n = 2; n < 100; n++) {
                const sfx = ` (${n})`;
                const cand = `${cleanName.slice(0, Math.max(1, 60 - sfx.length)).trimEnd()}${sfx}`;
                if (!taken.has(cand.toLowerCase())) { uniqueName = cand; break; }
            }
        }
        const id = randomBytes(16).toString('hex');
        const wavPath = path.join(p.libDir, `${id}.wav`);
        const entry = {
            id,
            name: uniqueName,
            recipe: cleanRecipe,
            transcript: cleanTranscript,
            hasAudio: Boolean(cleanAudio),
            bytes: cleanAudio ? cleanAudio.length : 0,
            createdAt: Date.now(),
        };
        const nextItems = [entry, ...idx.items];
        const ops = [];
        if (cleanAudio) ops.push({ op: 'write', to: wavPath, data: cleanAudio });
        const markerIndex = ops.length;
        if (idx.exists) {
            ops.push({ op: 'replace', to: p.libIndex, data: serializeIndex(nextItems), expectedSha256: idx.sha });
        } else {
            ops.push({ op: 'write', to: p.libIndex, data: serializeIndex(nextItems) });
        }
        ops.push(...orphans.ops);
        commitFiles(p.root, ops, { markerIndex });
        return entry;
    } finally {
        ownedAudio?.fill(0);
    }
}

export function renameLibraryEntry(userRoot, id, name) {
    if (typeof id !== 'string' || !HEX32_RE.test(id)) {
        throw Object.assign(new Error('Voice not found.'), { status: 404 });
    }
    const p = assertUserRoot(userRoot);
    const cleanName = sanitizeLibraryName(name);
    const idx = readLibraryIndex(p);
    const pos = idx.items.findIndex(i => i.id === id);
    if (pos < 0) throw Object.assign(new Error('Voice not found.'), { status: 404 });
    const clash = idx.items.some(i => i.id !== id && String(i.name || '').trim().toLowerCase() === cleanName.toLowerCase());
    if (clash) throw Object.assign(new Error('A saved voice with that name already exists.'), { status: 409 });
    const nextItems = idx.items.map((item, i) => (i === pos ? { ...item, name: cleanName } : item));
    commitFiles(p.root, [
        { op: 'replace', to: p.libIndex, data: serializeIndex(nextItems), expectedSha256: idx.sha },
    ]);
    return nextItems[pos];
}

export function deleteLibraryEntry(userRoot, id) {
    if (typeof id !== 'string' || !HEX32_RE.test(id)) {
        throw Object.assign(new Error('Voice not found.'), { status: 404 });
    }
    const p = assertUserRoot(userRoot);
    const idx = readLibraryIndex(p);
    const hit = idx.items.find(i => i.id === id);
    if (!hit) throw Object.assign(new Error('Voice not found.'), { status: 404 });
    const nextItems = idx.items.filter(i => i.id !== id);
    const keepIds = new Set(nextItems.map(i => i.id));
    const ops = [
        { op: 'replace', to: p.libIndex, data: serializeIndex(nextItems), expectedSha256: idx.sha },
        ...collectOrphanLibraryWavs(p, keepIds).ops,
    ];
    commitFiles(p.root, ops, { markerIndex: 0 });
    return true;
}
