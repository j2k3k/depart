/**
 * Layer 5a: Unified Voice Studio CRUD actions (`recent`, `prune`, `info`, `listen`, `preview`,
 * `revoice`, `recreate`, `preset`, `forget`, `attach`, `detach`), standalone My Voices library
 * & Player default operations, hardened custom WAV upload, and World Rules archetype audition.
 */
import { randomBytes } from 'node:crypto';
import {
    ALLOWED_QWEN_LANGUAGES,
    defaultAuditionTextForLanguage,
    isSafeDeliverySlotKey,
    STANDARD_DELIVERY_SLOTS,
    STANDARD_DELIVERY_SLOTS_BY_KEY,
    VOICE_TRAITS,
} from '../../../shared/lib/voice-traits.js';
import { anySignal } from '../llm-backend.mjs';
import { matchArchetypeVoice, normalizeVoiceArchetypes, resolveArchetypeSpec } from './archetypes.mjs';
import { isArchetypeRecipe, newRecipe, resolveNarratorVoice, synthesisRequest, voiceFields } from './design.mjs';
import {
    MAX_LIBRARY_ITEMS,
    deleteLibraryEntry,
    deletePlayerDefault,
    listLibrary,
    readLibraryEntry,
    readPlayerDefault,
    renameLibraryEntry,
    sanitizeTranscript,
    saveLibraryEntry,
    savePlayerDefault,
} from './library.mjs';
import {
    MAX_DELIVERY_TAKE_BYTES,
    MAX_UPLOAD_WAV_BYTES,
    reconstructUploadedWav,
    silentRefWav,
    SpeechError,
} from './presets.mjs';
import { splitSpeech } from './script.mjs';
import { hash, safe, check, lookup, target as cardTarget, findCard, speakers, encode } from './playback.mjs';
import { validateOpenAiVoiceExpr } from './worker.mjs';

const SILENT_REF_WAV = silentRefWav();
const isSilentPlaceholder = (buf) => !buf || (Buffer.isBuffer(buf) && (buf.length <= 1024 || buf.equals(SILENT_REF_WAV)));
const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;
const MAX_UPLOAD_B64_CHARS = 1398176;
const BATCH_ID_RE = /^[a-zA-Z0-9_-]{4,48}$/;

const cleanBatchId = (raw) => (BATCH_ID_RE.test(String(raw || '').trim()) ? String(raw).trim() : randomBytes(8).toString('hex'));
const forbidden = (detail = 'Cannot modify saved voice defaults or library during a Try.') =>
    Object.assign(new SpeechError('voice_forbidden'), { status: 403, detail });
const scopeTag = (user, ctx, standalone) => {
    const stand = Boolean(standalone && !ctx?.held);
    return {
        _user: user || ctx?.user || '',
        _tryId: stand ? '' : (ctx?.tryId || ''),
        _ctxKey: stand ? '' : (ctx?.key || ''),
    };
};
const clampBlend = (raw, fallback) => (Number.isFinite(Number(raw)) ? Math.min(1, Math.max(0, Number(raw))) : fallback);

function putStaged(stage, { user, ctx, t, row = null, standalone = false, batchId = '', phase = 'ready', audio, recipe, auditionText = '' }) {
    const stand = Boolean(standalone && !ctx?.held);
    return stage.put({
        user: user || ctx?.user || '',
        ctxKey: stand ? '' : (ctx?.key || ''),
        tryId: stand ? '' : (ctx?.tryId || ''),
        targetKind: t.kind,
        targetId: t.id,
        cardKey: row?.key || t.row?.key || '',
        cardRevision: row?.revision || t.row?.revision || '',
        slotKey: t.slot || '',
        batchId,
        phase,
        audio,
        recipe,
        auditionText,
        last: ctx?.session?.snapshot?.()?.turn || 0,
    });
}

function stagedSample(staged) {
    return {
        ticket: staged.ticket,
        audio: staged.audio ? Buffer.from(staged.audio) : null,
        recipe: staged.recipe,
        transcript: staged.auditionText || '',
        batchId: staged.batchId || '',
        phase: staged.phase,
        slotKey: staged.slotKey || '',
    };
}

function resolveDeliverySlots(worldRules = null) {
    const slots = STANDARD_DELIVERY_SLOTS.map(s => ({ ...s, defaultMoodWords: [...s.defaultMoodWords] }));
    const byKey = new Map(slots.map(s => [s.key, s]));
    for (const custom of (worldRules?.voiceDeliveries || [])) {
        if (!custom?.key || !isSafeDeliverySlotKey(custom.key)) continue;
        const hit = byKey.get(custom.key);
        if (hit) {
            if (custom.words?.length) hit.defaultMoodWords = [...custom.words];
            if (custom.instructHint) hit.instructHint = custom.instructHint;
        } else {
            const label = custom.label || custom.key;
            const item = {
                key: custom.key,
                label,
                shortLabel: String(label).split(' / ')[0].trim(),
                defaultMoodWords: [...(custom.words || [])],
                instructHint: custom.instructHint || `Speaking in a ${label} tone.`,
                designLine: 'Listen to how I say this right now.',
                auditionLine: 'Hear that? Everything feels different when I say it like this.',
            };
            byKey.set(custom.key, item);
            slots.push(item);
        }
    }
    return slots;
}

function resolveTarget(body, ctx, rows) {
    const rawTarget = (body.target && typeof body.target === 'object' && !Array.isArray(body.target)) ? body.target : null;
    const kind = rawTarget?.kind || (body.card ? 'card' : (body.id === '@narrator' ? 'narrator' : (body.id === '@player' ? 'player' : (body.id ? 'temp' : ''))));
    const scope = rawTarget?.scope === 'default' ? 'default' : 'story';
    const rawSlot = String(rawTarget?.slot ?? body.slot ?? '').trim().toLowerCase();
    const slot = rawSlot ? (isSafeDeliverySlotKey(rawSlot) ? rawSlot : check(false)) : '';

    if (kind === 'narrator') return { kind: 'narrator', scope: 'story', id: '@narrator', row: null, slot };
    if (kind === 'player') {
        if (scope === 'default' && slot) check(false);
        return { kind: 'player', scope, id: '@player', row: null, slot };
    }
    if (kind === 'library') return { kind: 'library', scope: 'default', id: '@library', row: null, slot: '' };
    const cardRef = rawTarget?.card || body.card || null;
    if (cardRef && ctx && rows) {
        const row = rows.find(r => r.book === cardRef.book && r.entry.uid === cardRef.uid);
        const dest = row && ctx.session.speakerId(row.entry.comment);
        check(row && !row.entry.disable && findCard(ctx, rows, dest) === row);
        if (cardRef.name) check(row.entry.comment === cardRef.name);
        return { kind: 'card', scope: 'story', id: dest, row, cardRef, slot };
    }
    const rawId = rawTarget?.id || body.id || '';
    if (rawId && ctx?.labels?.has(rawId)) return { kind: 'temp', scope: 'story', id: rawId, row: null, slot };
    throw new Error('Unavailable');
}

export function collectBlendSources({ ctx, rows = [], userRoot = '', choices = [], preferred = null, worker = null, excludeCard = null, excludeId = '' } = {}) {
    if (!ctx || worker?.directTts) return [];
    const session = ctx.session;
    const list = [];
    if (excludeId !== '@narrator') {
        list.push({ id: '@narrator', label: 'Narrator', ref: { kind: 'narrator' } });
    }
    if (excludeId !== '@player') {
        const pMode = session.getPlayerMode?.() || 'inherit';
        const pInfo = session.info('@player');
        const pDef = userRoot ? readPlayerDefault(userRoot, { includeAudio: false }) : null;
        const hasPlayerVoice = pMode !== 'off' && Boolean(
            (pInfo.attached && pInfo.recipe?.source !== 'openai')
            || pDef?.hasAudio
            || choices?.some(c => c.forPlayer),
        );
        if (hasPlayerVoice) {
            list.push({ id: '@player', label: 'Your Voice (Player)', ref: { kind: 'player', scope: 'story' } });
        }
    }
    for (const r of rows) {
        if (!r?.entry || r.entry.disable || r.entry.depart_type !== 'character' || !r.entry.comment?.trim()) continue;
        if (excludeCard && r.book === excludeCard.book && r.entry.uid === excludeCard.uid) continue;
        const cid = session.speakerId(r.entry.comment);
        const ci = session.info(cid);
        const hasVoice = Boolean((ci.attached && ci.recipe?.source !== 'openai') || ci.remaining > 0 || preferred?.(cid));
        if (!hasVoice) continue;
        list.push({
            id: `card:${r.book}:${r.entry.uid}`,
            label: `Character: ${r.entry.comment}`,
            ref: { kind: 'card', card: { book: r.book, uid: r.entry.uid, name: r.entry.comment } },
        });
    }
    return list;
}

async function resolveOpaqueSourceWav(ref, {
    ctx, rows, userRoot, choices, allChoices, worldRules, anchors, preferred = null, worker = null, signal = null, synthesize = true,
}) {
    if (!ref || typeof ref !== 'object') return null;
    const kind = String(ref.kind || '').trim();
    const pick = (obj) => {
        if (!obj?.audio) return null;
        if (isSilentPlaceholder(obj.audio)) { obj.audio.fill?.(0); return null; }
        return { audio: obj.audio, transcript: obj.transcript || '', recipe: obj.recipe };
    };
    if (kind === 'library') return pick(readLibraryEntry(userRoot, String(ref.libraryId || ref.id || ''), { includeAudio: true }));
    if (kind === 'player' && ref.scope === 'default') return pick(readPlayerDefault(userRoot, { includeAudio: true }));
    if (!ctx) return null;
    if (kind === 'narrator') {
        const custom = pick(ctx.session.readSpecial('@narrator'));
        if (custom) return custom;
        const narrSpec = resolveNarratorVoice(worldRules, anchors, { narratorPreset: ctx.session.getNarratorPreset() });
        if (narrSpec.preset) {
            const np = choices?.find(c => c.id === narrSpec.preset) || allChoices?.find(c => c.id === narrSpec.preset);
            if (np) return { audio: np.read(), transcript: np.transcript || '', recipe: { seed: np.seed } };
        }
        const sb = narrSpec.isDefault ? anchors.readStorybook('narrator') : null;
        if (sb) return { audio: sb, transcript: narrSpec.request.text, recipe: narrSpec.recipe };
        const cached = ctx.narratorCache?.get(narrSpec.key);
        if (cached?.audio && !cached.disposed) {
            return { audio: Buffer.from(cached.audio), transcript: narrSpec.request.text, recipe: narrSpec.recipe };
        }
        if (ctx.render && !worker?.directTts && (!worker || worker.available())) {
            if (!synthesize) return { audio: null, canSynthesize: true, transcript: narrSpec.request.text, recipe: narrSpec.recipe };
            const audio = await ctx.render(narrSpec.request, signal ? anySignal([ctx.lifetime.signal, signal]) : ctx.lifetime.signal);
            return audio ? { audio, transcript: narrSpec.request.text, recipe: narrSpec.recipe } : null;
        }
        return null;
    }
    if (kind === 'player') {
        const p = pick(ctx.session.readSpecial('@player')) || pick(readPlayerDefault(userRoot, { includeAudio: true }));
        if (p) return p;
        const legacy = choices?.find(c => c.forPlayer);
        return legacy ? { audio: legacy.read(), transcript: legacy.transcript || '', recipe: { seed: legacy.seed } } : null;
    }
    if (kind === 'card' && ref.card) {
        const row = rows.find(r => r.book === ref.card.book && r.entry.uid === ref.card.uid);
        if (!row || row.entry.disable) return null;
        const cid = ctx.session.speakerId(row.entry.comment);
        const heard = pick(ctx.session.listen(cid));
        if (heard) return heard;
        const pref = preferred?.(cid);
        return pref ? { audio: pref.read(), transcript: pref.transcript || '', recipe: { seed: pref.seed } } : null;
    }
    if (kind === 'temp' && ref.id && ctx.labels.has(ref.id)) return pick(ctx.session.listen(ref.id));
    if (kind === 'preset' && ref.id) {
        const p = choices?.find(c => c.id === ref.id) || allChoices?.find(c => c.id === ref.id);
        return p ? { audio: p.read(), transcript: p.transcript || '', recipe: { seed: p.seed } } : null;
    }
    return null;
}

function buildRecipeFromBody(body, baseFields, fallbackRecipe = null) {
    const rawTraits = (body.traits && typeof body.traits === 'object' && !Array.isArray(body.traits)) ? body.traits : {};
    const merged = {};
    for (const [k, list] of Object.entries(VOICE_TRAITS)) {
        merged[k] = [rawTraits[k], baseFields?.[k], fallbackRecipe?.[k]].find(v => typeof v === 'string' && list.includes(v)) || list[0];
    }
    const numOpt = (v) => (v !== undefined && v !== null && v !== '' && typeof v !== 'boolean' ? Number(v) : undefined);
    const seedRaw = numOpt(body.seed);
    const seed = Number.isInteger(seedRaw) && seedRaw >= 0 && seedRaw <= 0xffffffff ? seedRaw : undefined;
    const rawLang = typeof body.language === 'string' ? body.language.trim().toLowerCase() : '';
    const language = ALLOWED_QWEN_LANGUAGES.has(rawLang) ? rawLang : (fallbackRecipe?.language || 'english');
    const directions = String(body.directions ?? '').trim().slice(0, 1000);
    const pronunciation = String(body.pronunciation ?? fallbackRecipe?.pronunciation ?? '').trim().slice(0, 60);
    const ttsVoice = typeof body.ttsVoice === 'string' ? body.ttsVoice.trim().slice(0, 128) : '';
    const auditionText = sanitizeTranscript(body.auditionText || '');
    const source = body.source || (ttsVoice ? 'openai' : (body.blendFrom ? 'blend' : 'design'));
    const vtlShift = numOpt(body.vtlShift);
    const speed = numOpt(body.speed);
    const temperature = numOpt(body.temperature);
    return newRecipe({
        ...merged,
        ...(seed !== undefined ? { seed } : {}),
        ...(source ? { source } : {}),
        ...(directions ? { directions } : {}),
        ...(vtlShift !== undefined ? { vtlShift } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(language !== 'english' ? { language } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(ttsVoice ? { ttsVoice } : {}),
        ...(auditionText ? { auditionText } : {}),
    }, pronunciation);
}

function renderDirectTts({ worker, anchors, user, ctx, standalone, signal, worldRules = null }, recipe, text, slotKey = '') {
    const req = synthesisRequest(recipe, null, anchors);
    const stdMeta = slotKey && Object.hasOwn(STANDARD_DELIVERY_SLOTS_BY_KEY, slotKey) ? STANDARD_DELIVERY_SLOTS_BY_KEY[slotKey] : null;
    const customMeta = (!stdMeta && slotKey && Array.isArray(worldRules?.voiceDeliveries))
        ? worldRules.voiceDeliveries.find(d => d?.key === slotKey)
        : null;
    const moodHint = stdMeta?.openaiMoodHint || customMeta?.instructHint || '';
    const instruct = [req.instruct, moodHint].filter(Boolean).join(' ').slice(0, 800);
    return worker.render({
        text: text || req.text || defaultAuditionTextForLanguage(recipe.language || 'english'),
        voiceHint: {
            instruct,
            ttsVoice: recipe.ttsVoice || '',
            speed: (recipe.speed ?? 1.0) * (stdMeta?.openaiSpeedNudge || 1.0),
            seed: recipe.seed,
            autoVariety: false,
        },
        ...scopeTag(user, ctx, standalone),
    }, ctx ? anySignal([ctx.lifetime.signal, signal]) : signal);
}

export async function handleAuditionArchetype({
    body, ctx = null, user = ctx?.user || '', render = ctx?.render, lifetimeSignal = ctx?.lifetime?.signal,
    signal, live, busy, cancelPreseed, anchors,
}) {
    live();
    cancelPreseed('', user);
    if (busy()) throw new SpeechError('voice_busy');
    const archId = String(body.archetypeId || 'audition').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 48) || 'audition';
    const rawSub = body.subtype && typeof body.subtype === 'object' ? { ...body.subtype, id: body.subtype.id || 'preview' } : null;
    const sub = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [{ id: archId, nounPattern: 'audition', subtypes: rawSub ? [rawSub] : [] }],
    }).archetypes[0]?.subtypes[0];
    check(sub);
    const rawSeed = rawSub?.seed !== undefined && rawSub?.seed !== null && rawSub?.seed !== '' && typeof rawSub?.seed !== 'boolean'
        ? Number(rawSub.seed)
        : NaN;
    const seed = Number.isInteger(rawSeed) && rawSeed >= 0 && rawSeed <= 0xffffffff ? rawSeed : undefined;
    const recipe = newRecipe({
        accent: sub.accent, age: sub.age, register: sub.register, pitch: sub.pitch,
        texture: sub.texture, pace: sub.pace, tone: sub.tone,
        archetype: archId, subtype: sub.id, vtlRange: sub.vtlShift,
        ...(seed !== undefined ? { seed } : {}),
    });
    const audio = await render(synthesisRequest(recipe, sub, anchors), lifetimeSignal ? anySignal([lifetimeSignal, signal]) : signal);
    try {
        live();
        return encode({ audio });
    } finally {
        audio?.fill?.(0);
    }
}

/* ================================================================== */
/* Standalone Upload Handler (`POST /api/relay/voices/upload`)        */
/* ================================================================== */
export async function handleUploadVoice({ body, ctx = null, user, userRoot, isTry, stage, rows = [] }) {
    if (!user || !userRoot) throw forbidden('User session required.');
    const t = resolveTarget(body, ctx, rows);
    if ((isTry || ctx?.held) && (t.kind === 'library' || t.scope === 'default')) {
        throw forbidden('Exit Try to upload voices to My Voices or your default Player Voice.');
    }
    if (!ctx && t.scope === 'story' && t.kind !== 'library') {
        throw Object.assign(new SpeechError('voice_unavailable'), { status: 400, detail: 'Open a story to upload a story voice.' });
    }
    const b64 = body.wavBase64;
    if (typeof b64 !== 'string' || b64.length < 60 || b64.length > MAX_UPLOAD_B64_CHARS || !BASE64_RE.test(b64)) {
        throw Object.assign(new SpeechError('voice_upload_invalid'), { status: 400, detail: 'Audio clip must be a valid WAV under 1 MiB.' });
    }
    const rawBuf = Buffer.from(b64, 'base64');
    let reconstructed;
    try {
        if (rawBuf.length > MAX_UPLOAD_WAV_BYTES) {
            throw Object.assign(new SpeechError('voice_upload_invalid'), { status: 400, detail: 'Audio clip exceeds the 1 MiB limit.' });
        }
        reconstructed = reconstructUploadedWav(rawBuf, {
            minSec: 2.0,
            maxSec: t.slot ? 10.0 : 15.0,
            maxBytes: t.slot ? MAX_DELIVERY_TAKE_BYTES : MAX_UPLOAD_WAV_BYTES,
        });
    } finally {
        rawBuf.fill(0);
    }

    const clipTranscript = sanitizeTranscript(body.clipTranscript || '');
    const recipe = newRecipe({
        ...voiceFields({}, ''),
        source: 'upload',
        ...(clipTranscript ? { clipTranscript } : {}),
    }, String(body.pronunciation || '').trim().slice(0, 60));
    const batchId = cleanBatchId(body.batchId);
    const staged = putStaged(stage, {
        user, ctx, t, standalone: t.scope === 'default' || t.kind === 'library',
        batchId, phase: 'ready', audio: reconstructed.wav, recipe, auditionText: clipTranscript,
    });
    return {
        wav: staged.audio.toString('base64'),
        ticket: staged.ticket,
        batchId,
        phase: 'ready',
        recipe,
        transcript: clipTranscript,
        durationSec: reconstructed.durationSec,
        ...(t.slot ? { slot: t.slot } : {}),
        ...(t.row ? { target: cardTarget(t.row) } : {}),
    };
}

/* ================================================================== */
/* Standalone & In-Story My Voices Library Actions                    */
/* ================================================================== */
export async function handleLibraryAction({
    action, body, ctx = null, user, userRoot, isTry, worker, signal, stage, rows = [],
    changedVoices = null, anchors,
}) {
    if (!user || !userRoot) throw forbidden('User session required.');

    if (action === 'library-list') {
        const playerDefault = readPlayerDefault(userRoot, { includeAudio: false });
        return {
            items: listLibrary(userRoot),
            maxItems: MAX_LIBRARY_ITEMS,
            playerDefault: playerDefault ? {
                hasAudio: playerDefault.hasAudio,
                recipe: playerDefault.recipe,
                transcript: playerDefault.transcript,
                updatedAt: playerDefault.updatedAt,
            } : null,
        };
    }

    const libId = String(body.libraryId || '');
    if (action === 'library-listen') {
        const entry = readLibraryEntry(userRoot, libId, { includeAudio: true });
        if (!entry) throw Object.assign(new Error('Voice not found.'), { status: 404 });
        if (entry.audio) return encode({ audio: entry.audio });
        if (worker?.directTts && worker.available()) {
            const audio = await renderDirectTts({ worker, anchors, user, ctx, standalone: !ctx, signal }, entry.recipe, entry.transcript);
            try { return encode({ audio }); } finally { audio?.fill?.(0); }
        }
        throw Object.assign(new SpeechError('voice_missing'), { status: 409 });
    }
    if (action === 'library-rename') {
        if (isTry) throw forbidden();
        return { item: renameLibraryEntry(userRoot, libId, body.name) };
    }
    if (action === 'library-delete') {
        if (isTry) throw forbidden();
        deleteLibraryEntry(userRoot, libId);
        return { ok: true };
    }
    if (action === 'library-save') {
        if (isTry) throw forbidden('Exit Try to save voices to My Voices.');
        let src = null;
        if (body.ticket) {
            const staged = stage.get(body.ticket, { user, tryId: '', phase: 'ready' });
            if (!staged) throw new Error('Voice expired');
            src = { audio: staged.audio ? Buffer.from(staged.audio) : null, recipe: staged.recipe, transcript: staged.auditionText || '' };
        } else {
            const t = resolveTarget(body, ctx, rows);
            if (t.kind === 'player' && t.scope === 'default') {
                src = readPlayerDefault(userRoot, { includeAudio: true });
            } else if (ctx) {
                src = ctx.session.listen(t.id);
            }
        }
        try {
            if (!src?.recipe) throw new Error('No voice recipe available to save.');
            return { item: saveLibraryEntry(userRoot, { name: body.name, recipe: src.recipe, transcript: src.transcript || '', audio: src.audio || null }) };
        } finally {
            src?.audio?.fill?.(0);
        }
    }
    if (action === 'library-load') {
        const t = resolveTarget(body, ctx, rows);
        if (t.kind === 'library') throw new Error('Unavailable');
        if ((isTry || ctx?.held) && t.scope === 'default') {
            throw forbidden('Exit Try to update your default Player Voice.');
        }
        if (!body.stageOnly && t.kind === 'card') {
            check(t.row && body.card?.revision === t.row.revision && body.card?.key === t.row.key);
        }
        const entry = readLibraryEntry(userRoot, libId, { includeAudio: true });
        if (!entry) throw Object.assign(new Error('Voice not found.'), { status: 404 });
        const batchId = cleanBatchId(body.batchId);
        try {
            const isStandalonePlayerDefault = t.kind === 'player' && t.scope === 'default';
            if (body.stageOnly || (!ctx && !isStandalonePlayerDefault)) {
                const stagedAudio = entry.audio ? Buffer.from(entry.audio) : null;
                const staged = putStaged(stage, {
                    user, ctx, t, standalone: t.scope === 'default' || !ctx,
                    batchId, phase: 'ready', audio: stagedAudio, recipe: entry.recipe, auditionText: entry.transcript || '',
                });
                return {
                    ticket: staged.ticket, batchId, phase: 'ready', recipe: entry.recipe, transcript: entry.transcript || '',
                    ...(staged.audio ? { wav: staged.audio.toString('base64') } : {}),
                    ...(t.row ? { target: cardTarget(t.row) } : {}),
                };
            }
            if (isStandalonePlayerDefault) {
                savePlayerDefault(userRoot, { recipe: entry.recipe, transcript: entry.transcript, audio: entry.audio || null });
            } else {
                const stagedAudio = entry.audio ? Buffer.from(entry.audio) : null;
                const staged = putStaged(stage, {
                    user, ctx, t, batchId, phase: 'ready', audio: stagedAudio, recipe: entry.recipe, auditionText: entry.transcript || '',
                });
                try {
                    ctx.session.attach(t.id, staged.ticket, t.row ? cardTarget(t.row) : null, t.id, {
                        slotKey: t.slot, targetKind: t.kind,
                    });
                } catch (err) {
                    stage.discard(staged.ticket, { user });
                    throw err;
                }
                if (t.kind === 'player' && ctx.session.getPlayerMode() === 'off') ctx.session.setPlayerMode('custom');
                ctx.store?.checkpoint();
            }
            if (ctx) changedVoices?.(ctx);
            return { ok: true, recipe: entry.recipe };
        } finally {
            entry.audio?.fill?.(0);
        }
    }

    throw new Error('Unknown library action');
}

/* ================================================================== */
/* Unified Studio Actions (All 5 Targets + 2-Phase MLX + OpenAI-TTS)  */
/* ================================================================== */
export async function handleStudioAction({
    action, body, ctx, signal, rows, choices, allChoices = null, options, preferred, live, design, changedVoices,
    worldRules = null, anchors, worker = null, renderWithAnchors = null, stage = null, user = '', userRoot = '', isTry = false,
}) {
    const session = ctx?.session || null;
    const store = ctx?.store || null;
    const deliverySlots = resolveDeliverySlots(worldRules);
    const engineInfo = worker?.engineInfo ? await worker.engineInfo({ signal }) : {
        kind: worker?.directTts ? 'openai-tts' : 'mlx', model: '', defaultVoice: '', supportsBlend: false, voices: [],
    };

    if (action === 'recent') {
        const recent = [];
        const ids = new Set(options.recipes.map(r => r.id));
        if (ids.size) for (const m of ctx.read().slice(-120)) {
            if (m.mes && !m.is_system && !m.is_user) speakers(ctx, splitSpeech(m.mes, worldRules), rows);
        }
        for (const [id, name] of ctx.labels) {
            if (!ids.has(id) || !lookup(name, rows)) continue;
            const info = session.info(id);
            if (!info.attached && !preferred(id)) recent.push({ id, name, ...info });
        }
        return { recent: recent.reverse().slice(0, 32), cards: rows.filter(r => !r.entry.disable).map(r => ({ ...cardTarget(r), name: r.entry.comment })), engine: engineInfo };
    }
    if (action === 'prune') {
        const pruneBook = (typeof body.book === 'string' && safe(body.book)) ? body.book : (ctx.held?.book || ctx.meta.book);
        const key = hash([pruneBook, body.cardId]).slice(0, 32);
        if (!rows.some(r => r.key === key)) { ctx.prune(new Set([key])); changedVoices(ctx); }
        return {};
    }

    const t = resolveTarget(body, ctx, rows);
    const { row, id } = t;
    const isStandaloneDefault = t.kind === 'player' && t.scope === 'default';
    if ((isTry || ctx?.held) && isStandaloneDefault && ['revoice', 'preview', 'recreate', 'attach', 'detach'].includes(action)) {
        throw forbidden('Exit Try before modifying your default Player Voice.');
    }
    const directCtx = { worker, anchors, user, ctx, standalone: isStandaloneDefault, signal, worldRules };
    const audition = (sample) => {
        const p = sample.preset && choices.find(c => c.id === sample.preset);
        if (p?.readAudition) { sample.audio?.fill?.(0); sample.audio = p.readAudition(); }
        return {
            ...(sample.audio ? encode(sample) : { ticket: sample.ticket }),
            ...(sample.recipe ? { recipe: sample.recipe } : {}),
            ...(sample.transcript !== undefined ? { transcript: sample.transcript } : {}),
            ...(sample.batchId ? { batchId: sample.batchId } : {}),
            ...(sample.phase ? { phase: sample.phase } : {}),
            ...(sample.slotKey ? { slot: sample.slotKey } : {}),
        };
    };

    if (action === 'info' || action === 'listen') {
        const presets = choices.filter(p => !p.forPlayer).map(p => ({ id: p.id, pronunciation: p.pronunciation }));
        if (isStandaloneDefault) {
            const def = readPlayerDefault(userRoot, { includeAudio: action === 'listen' });
            if (action === 'listen') {
                if (body.ticket) {
                    const ctxKeys = (!isTry && !ctx?.held && ctx) ? ['', ctx.key] : [''];
                    return audition(stagedSample(check(stage.get(body.ticket, { user, ctxKeys, tryId: '', targetKind: 'player', targetId: '@player', slotKey: '' }))));
                }
                check(def);
                if (def.audio) return encode({ audio: def.audio });
                if (worker?.directTts && worker.available()) {
                    const audio = await renderDirectTts(directCtx, def.recipe, def.transcript);
                    try { return encode({ audio }); } finally { audio?.fill?.(0); }
                }
                throw new SpeechError('voice_missing');
            }
            return {
                attached: Boolean(def), remembered: Boolean(def), remaining: 0,
                pronunciation: def?.recipe?.pronunciation || '',
                ...(def?.recipe ? { recipe: def.recipe } : {}),
                deliveryTakes: {}, deliverySlots, available: worker ? Boolean(worker.available()) : true, engine: engineInfo, presets,
                blendSources: [],
            };
        }

        const info = session.info(id);
        const preset = t.kind === 'card' && !info.attached ? preferred(id) : null;
        if (action === 'listen') {
            if (!body.ticket && preset && !t.slot) return encode({ audio: (preset.readAudition || preset.read)() });
            if (!body.ticket && t.kind === 'narrator' && !info.attached && !t.slot) {
                const narrSpec = resolveNarratorVoice(worldRules, anchors, { narratorPreset: session.getNarratorPreset() });
                if (worker?.directTts) return encode({ audio: await renderDirectTts(directCtx, narrSpec.recipe, narrSpec.request.text) });
                const sb = narrSpec.isDefault ? anchors.readStorybook('narrator') : null;
                return encode({ audio: sb || await ctx.render(narrSpec.request, anySignal([ctx.lifetime.signal, signal])) });
            }
            if (!body.ticket && t.kind === 'player' && !info.attached && !t.slot) {
                const def = readPlayerDefault(userRoot, { includeAudio: true });
                if (def?.audio) return encode({ audio: def.audio });
                if (def && worker?.directTts) return encode({ audio: await renderDirectTts(directCtx, def.recipe, def.transcript) });
                const legacy = choices.find(p => p.forPlayer);
                if (legacy) return encode({ audio: legacy.read() });
                throw new Error('No Player Voice configured');
            }
            const sample = check(session.listen(id, body.ticket, t.slot));
            if (isSilentPlaceholder(sample.audio) && sample.recipe) {
                sample.audio?.fill?.(0);
                if (worker?.directTts) {
                    sample.audio = await renderDirectTts(directCtx, sample.recipe, sample.transcript, t.slot);
                } else if (ctx.render) {
                    const spec = isArchetypeRecipe(sample.recipe) ? resolveArchetypeSpec(sample.recipe, worldRules?.voiceArchetypes) : null;
                    sample.audio = await ctx.render(synthesisRequest(sample.recipe, spec, anchors), anySignal([ctx.lifetime.signal, signal]));
                }
            }
            return audition(sample);
        }
        return {
            ...info, available: worker ? Boolean(worker.available()) : true, engine: engineInfo, deliverySlots, presets,
            blendSources: collectBlendSources({
                ctx, rows, userRoot, choices, preferred, worker,
                excludeCard: row ? { book: row.book, uid: row.entry.uid } : null,
                excludeId: t.kind === 'narrator' ? '@narrator' : (t.kind === 'player' ? '@player' : ''),
            }),
            ...(preset && { defaultPreset: preset.id }),
            target: row ? cardTarget(row) : undefined,
        };
    }

    if (action === 'revoice') {
        if (worker && !worker.available()) throw new SpeechError('voice_missing');
        if (worker?.directTts) throw new Error('Revoice is only used for MLX voices');
        const scopeFilter = isStandaloneDefault
            ? { user, ctxKey: '', tryId: '', targetKind: t.kind, targetId: t.id, slotKey: t.slot, phase: 'design' }
            : { user: ctx.user, ctxKey: ctx.key, tryId: ctx.tryId || '', targetKind: t.kind, targetId: t.id, slotKey: t.slot, phase: 'design' };
        const designEntry = check(stage.take(String(body.designTicket || ''), scopeFilter));
        const blendSpec = body.blendFrom || (t.slot ? { kind: t.kind, scope: t.scope, card: t.cardRef, id: t.id } : null);
        const identitySrc = await resolveOpaqueSourceWav(blendSpec, {
            ctx, rows, userRoot, choices, allChoices, worldRules, anchors, preferred, worker, signal,
        });
        if (!identitySrc?.audio) {
            designEntry.audio?.fill?.(0);
            throw Object.assign(new SpeechError('voice_unavailable'), { status: 400, detail: 'Base voice required before matching or generating delivery takes.' });
        }
        const prosodySource = body.prosodySource === 'fresh' || Boolean(t.slot) ? 'fresh' : 'anchor';
        const anchorBlend = clampBlend(body.anchorBlend, prosodySource === 'fresh' ? 0.85 : 0.55);
        const slotMeta = t.slot ? deliverySlots.find(s => s.key === t.slot) : null;
        const text = sanitizeTranscript(body.auditionText || '')
            || (prosodySource === 'fresh' ? (slotMeta?.auditionLine || 'Listen carefully, I mean every single word.') : (designEntry.auditionText || defaultAuditionTextForLanguage(designEntry.recipe?.language || 'english')));
        const refText = prosodySource === 'fresh' ? (designEntry.auditionText || slotMeta?.designLine || text) : (identitySrc.transcript || text);
        let wav = null;
        try {
            wav = await worker.render({
                mode: 'revoice',
                design_audio: designEntry.audio,
                identity: identitySrc.audio,
                prosody_source: prosodySource,
                anchor_blend: anchorBlend,
                text,
                ref_text: refText,
                seed: designEntry.recipe.seed,
                language: designEntry.recipe.language || 'english',
                ...(designEntry.recipe.vtlShift ? { vtl_shift: designEntry.recipe.vtlShift } : {}),
                max_tokens: prosodySource === 'fresh' ? 140 : 235,
                temperature: 0.75,
                ...scopeTag(user, ctx, isStandaloneDefault),
            }, ctx ? anySignal([ctx.lifetime.signal, signal]) : signal);
            live();
        } catch (err) {
            wav?.fill?.(0);
            throw err;
        } finally {
            designEntry.audio?.fill?.(0);
            identitySrc.audio?.fill?.(0);
        }
        const finalRecipe = newRecipe({
            ...designEntry.recipe, seed: designEntry.recipe.seed,
            source: prosodySource === 'fresh' ? 'design' : 'blend', auditionText: text,
        }, designEntry.recipe.pronunciation || '');
        const staged = putStaged(stage, {
            user, ctx, t, row, standalone: isStandaloneDefault,
            batchId: designEntry.batchId || cleanBatchId(body.batchId),
            phase: 'ready', audio: wav, recipe: finalRecipe, auditionText: text,
        });
        return { ...audition(stagedSample(staged)), ...(row ? { target: cardTarget(row) } : {}) };
    }

    if (action === 'preview' || action === 'recreate' || action === 'preset') {
        if (worker && !worker.available()) throw new SpeechError('voice_missing');
        if (isTry && isStandaloneDefault) throw forbidden('Exit Try to customize your default Player Voice.');
        const recreate = action === 'recreate';
        const keepSiblings = Boolean(body.keepSiblings);
        const batchId = cleanBatchId(body.batchId);
        const designOnly = body.phase === 'design' && !worker?.directTts;
        if (ctx) { ctx.hasVoices = true; ctx.audition = null; }
        const existingRec = isStandaloneDefault
            ? readPlayerDefault(userRoot, { includeAudio: false })?.recipe
            : (session?.info(id)?.recipe || null);
        let sample;

        if (action === 'preset') {
            check(ctx && session);
            const p = check(choices.find(pr => !pr.forPlayer && pr.id === body.preset));
            sample = session.previewPreset(id, p, newRecipe(voiceFields({}, 'southern English'), body.pronunciation || p.pronunciation), {
                keepSiblings, batchId, targetKind: t.kind, cardKey: row?.key, cardRevision: row?.revision,
            });
        } else if (worker?.directTts) {
            const cardEvidence = [
                String(body.directions || ''),
                row?.entry?.depart_voice,
                row?.entry?.content,
                row?.entry?.depart_fixed,
                row?.entry?.depart_looks,
            ].filter(Boolean).join(' ');
            const recipe = recreate && existingRec
                ? existingRec
                : buildRecipeFromBody(
                    { ...body, source: 'openai' },
                    existingRec || voiceFields({}, cardEvidence, worldRules?.voiceArchetypes?.defaultAccent || ''),
                    existingRec,
                );
            const auditionText = sanitizeTranscript(body.auditionText || '')
                || (t.slot ? deliverySlots.find(s => s.key === t.slot)?.auditionLine : '')
                || defaultAuditionTextForLanguage(recipe.language || 'english');
            const audio = await renderDirectTts(directCtx, recipe, auditionText, t.slot);
            let finalRecipe = recipe;
            try {
                live();
                if (finalRecipe.ttsVoice?.includes('+') && worker?.engineInfo) {
                    const postEng = await worker.engineInfo({ signal });
                    if (!postEng.supportsBlend) {
                        const singleVoice = validateOpenAiVoiceExpr(finalRecipe.ttsVoice, { catalog: postEng.voices, supportsBlend: false });
                        if (singleVoice && singleVoice !== finalRecipe.ttsVoice) {
                            finalRecipe = newRecipe({ ...finalRecipe, ttsVoice: singleVoice }, finalRecipe.pronunciation || '');
                        }
                    }
                }
            } catch (err) {
                audio?.fill?.(0);
                throw err;
            }
            sample = stagedSample(putStaged(stage, {
                user, ctx, t, row, standalone: isStandaloneDefault, batchId, phase: 'ready', audio, recipe: finalRecipe, auditionText,
            }));
        } else {
            const slotMeta = t.slot ? deliverySlots.find(s => s.key === t.slot) : null;
            const rawDirections = recreate ? '' : String(body.directions || '').trim().slice(0, 1000);
            const directions = t.slot
                ? `${slotMeta?.instructHint || `Speaking in a ${t.slot} delivery.`} ${rawDirections}`.trim().slice(0, 1000)
                : rawDirections;
            const hasExplicitTuning = Boolean(
                body.traits || body.vtlShift !== undefined || body.language || body.temperature !== undefined
                || body.seed !== undefined || body.auditionText || body.blendFrom || t.slot || isStandaloneDefault
                || t.kind === 'narrator' || t.kind === 'player' || designOnly,
            );
            const auditionText = sanitizeTranscript(body.auditionText || '')
                || (designOnly && slotMeta?.designLine ? slotMeta.designLine : '')
                || (slotMeta?.auditionLine || '');

            if (isStandaloneDefault || hasExplicitTuning) {
                if (designOnly && body.blendFrom) {
                    const probe = await resolveOpaqueSourceWav(body.blendFrom, {
                        ctx, rows, userRoot, choices, allChoices, worldRules, anchors, preferred, worker, signal, synthesize: false,
                    });
                    const ok = Boolean(probe?.audio || probe?.canSynthesize);
                    probe?.audio?.fill?.(0);
                    if (!ok) {
                        throw Object.assign(new SpeechError('voice_unavailable'), { status: 400, detail: 'Choose a voice that already has a recorded sample before matching.' });
                    }
                }
                const inferred = (!recreate && !body.traits && ctx && design && row?.entry)
                    ? await design(row.entry, directions)(signal)
                    : voiceFields(body.traits || existingRec || {}, directions, worldRules?.voiceArchetypes?.defaultAccent || '');
                const recipe = recreate && existingRec ? existingRec : buildRecipeFromBody({ ...body, directions, auditionText }, inferred, existingRec);
                const req = synthesisRequest(recipe, null, anchors, {
                    directions, auditionText: auditionText || undefined,
                    maxTokens: t.slot ? 130 : undefined, mode: designOnly ? 'design_only' : undefined,
                });
                const anchorSrc = (!designOnly && body.blendFrom)
                    ? await resolveOpaqueSourceWav(body.blendFrom, {
                        ctx, rows, userRoot, choices, allChoices, worldRules, anchors, preferred, worker, signal,
                    })
                    : null;
                if (!designOnly && body.blendFrom && !anchorSrc?.audio) {
                    throw Object.assign(new SpeechError('voice_unavailable'), { status: 400, detail: 'Could not load the selected source voice to blend.' });
                }
                const combined = ctx ? anySignal([ctx.lifetime.signal, signal]) : signal;
                let audio = null;
                try {
                    const tags = scopeTag(user, ctx, isStandaloneDefault);
                    const job = {
                        ...req,
                        ...(anchorSrc ? {
                            design_anchor: anchorSrc.audio,
                            design_anchor_text: anchorSrc.transcript || req.text,
                            anchor_blend: clampBlend(body.anchorBlend, 0.55),
                            prosody_source: body.prosodySource === 'fresh' ? 'fresh' : 'anchor',
                        } : {}),
                        ...tags,
                    };
                    if (anchorSrc) { delete job.anchorProfile; delete job.anchorTranscript; delete job.anchorBlend; }
                    if (!anchorSrc && ctx?.render) audio = await ctx.render(job, combined);
                    else if (!anchorSrc && renderWithAnchors) audio = await renderWithAnchors(job, combined, tags);
                    else audio = await worker.render(job, combined);
                    live();
                } catch (err) {
                    audio?.fill?.(0);
                    throw err;
                } finally {
                    anchorSrc?.audio?.fill?.(0);
                }
                if (!keepSiblings && ctx) session.cancelPreview();
                sample = stagedSample(putStaged(stage, {
                    user, ctx, t, row, standalone: isStandaloneDefault, batchId,
                    phase: designOnly ? 'design' : 'ready', audio, recipe, auditionText: req.text,
                }));
            } else {
                const autoMatch = !directions && !recreate && worldRules?.voiceArchetypes?.enabled
                    ? matchArchetypeVoice(row?.entry.comment, row?.entry, [], null, worldRules.voiceArchetypes)
                    : null;
                const designFn = autoMatch ? () => autoMatch : async (sig) => {
                    const base = await design(row?.entry, directions)(sig);
                    return directions ? { ...base, source: 'design', directions } : base;
                };
                sample = await session.preview(id, designFn, body.pronunciation || '', directions, recreate, {
                    keepSiblings, batchId, targetKind: t.kind, cardKey: row?.key, cardRevision: row?.revision,
                });
            }
        }
        if (signal.aborted || (ctx && !ctx.current())) { stage?.discard(sample.ticket); live(); }
        if (ctx) ctx.audition = { ticket: sample.ticket, id, revision: row?.revision, key: row?.key };
        return { ...audition(sample), ...(row ? { target: cardTarget(row) } : {}) };
    }

    if (action === 'forget') {
        check(session && !session.info(id).attached);
        session.forgetTemporary(id);
        ctx.labels.delete(id);
        changedVoices(ctx);
        store?.checkpoint();
        return {};
    }

    if (action === 'attach') {
        if ((isTry || ctx?.held) && (isStandaloneDefault || body.alsoSaveLibrary)) {
            throw forbidden('Exit Try before saving to My Voices or your default Player Voice.');
        }
        const discardList = Array.isArray(body.discardTickets) ? body.discardTickets : [];
        if (isStandaloneDefault) {
            const ticket = String(body.ticket || '');
            const ctxKeys = (!isTry && !ctx?.held && ctx) ? ['', ctx.key] : [''];
            const staged = check(stage.get(ticket, {
                user, ctxKeys, tryId: '', targetKind: 'player', targetId: '@player', slotKey: '', phase: 'ready',
            }));
            const audioCopy = staged.audio ? Buffer.from(staged.audio) : null;
            try {
                savePlayerDefault(userRoot, { recipe: staged.recipe, transcript: staged.auditionText || '', audio: audioCopy });
                if (body.alsoSaveLibrary?.name) {
                    saveLibraryEntry(userRoot, { name: body.alsoSaveLibrary.name, recipe: staged.recipe, transcript: staged.auditionText || '', audio: audioCopy });
                }
            } finally {
                audioCopy?.fill?.(0);
            }
            stage.discard(ticket, { user, tryId: '' });
            for (const dt of discardList) stage.discard(dt, { user, tryId: '' });
            if (staged.batchId) {
                stage.discardWhere(e => e.user === user && e.tryId === '' && ctxKeys.includes(e.ctxKey) && e.batchId === staged.batchId);
            }
            if (ctx) changedVoices(ctx);
            return { ok: true };
        }

        check(ctx && session);
        const cardObj = t.kind === 'card'
            ? (check(row && body.card?.revision === row.revision && body.card?.key === row.key), cardTarget(row))
            : null;
        const batchTickets = Array.isArray(body.tickets) && body.tickets.length ? body.tickets : [{ slot: t.slot, ticket: body.ticket }];
        check(batchTickets.length <= 9);
        const rawSourceId = typeof body.sourceId === 'string'
            ? body.sourceId.trim()
            : (t.kind === 'card' && typeof body.id === 'string' ? body.id.trim() : '');
        const fromTemp = t.kind === 'card' && Boolean(rawSourceId && ctx.labels.has(rawSourceId));
        const sourceId = fromTemp ? rawSourceId : id;
        const targetKinds = fromTemp ? (sourceId !== id ? ['temp'] : ['temp', 'card']) : [t.kind];
        const acceptAnyCtx = t.kind === 'player' && !isTry && !ctx.held;
        const batchIdsToClean = new Set();
        let librarySaved = null;
        let committed = 0;
        try {
            for (const item of batchTickets) {
                const tk = String(item?.ticket || '');
                const sk = item?.slot ? String(item.slot).trim().toLowerCase() : '';
                if (sk && !isSafeDeliverySlotKey(sk)) check(false);
                const stagedBefore = stage?.get(tk, {
                    user: ctx.user,
                    ...(acceptAnyCtx ? { ctxKeys: ['', ctx.key] } : { ctxKey: ctx.key }),
                    tryId: ctx.tryId || '',
                    targetKinds,
                    targetId: sourceId,
                    slotKey: sk,
                    phase: 'ready',
                });
                const libCopy = (!sk && body.alsoSaveLibrary?.name && stagedBefore && !librarySaved)
                    ? { recipe: stagedBefore.recipe, transcript: stagedBefore.auditionText || '', audio: stagedBefore.audio ? Buffer.from(stagedBefore.audio) : null }
                    : null;
                try {
                    session.attach(sourceId, tk, cardObj, id, {
                        discardTickets: discardList,
                        slotKey: sk,
                        skipBatchDiscard: batchTickets.length > 1,
                        targetKinds,
                        acceptAnyCtx,
                    });
                    committed++;
                    if (stagedBefore?.batchId) batchIdsToClean.add(stagedBefore.batchId);
                    if (libCopy) librarySaved = saveLibraryEntry(userRoot, { name: body.alsoSaveLibrary.name, ...libCopy });
                } finally {
                    libCopy?.audio?.fill?.(0);
                }
            }
            if (batchTickets.length > 1 && batchIdsToClean.size) {
                stage?.discardWhere(e => e.user === ctx.user && e.tryId === (ctx.tryId || '')
                    && (acceptAnyCtx ? (e.ctxKey === '' || e.ctxKey === ctx.key) : e.ctxKey === ctx.key)
                    && batchIdsToClean.has(e.batchId));
            }
            if (committed > 0 && t.kind === 'player' && session.getPlayerMode() === 'off') {
                session.setPlayerMode('custom');
            }
        } finally {
            if (committed > 0) {
                changedVoices(ctx);
                store?.checkpoint();
            }
        }
        return { ok: true, ...(librarySaved ? { libraryItem: librarySaved } : {}) };
    }

    if (action === 'detach') {
        if (isStandaloneDefault) {
            if (isTry) throw forbidden();
            deletePlayerDefault(userRoot);
            if (ctx) changedVoices(ctx);
            return { ok: true };
        }
        check(ctx && session);
        if (t.kind === 'card') {
            check(row && body.card?.revision === row.revision && body.card?.key === row.key);
            if (t.slot) session.detachDeliveryTake(id, cardTarget(row), t.slot);
            else session.detach(id, cardTarget(row));
        } else if (t.kind === 'narrator' || t.kind === 'player') {
            if (t.slot) session.detachDeliveryTake(id, null, t.slot);
            else session.detach(id, null);
        } else {
            throw new Error('Unknown action');
        }
        changedVoices(ctx);
        store?.checkpoint();
        return { ok: true };
    }

    throw new Error('Unknown action');
}
