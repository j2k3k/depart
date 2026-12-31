/**
 * Layer 4: Passage planning (`planPassage`), progressive clip synthesis (`speakChunk`),
 * and story/book context stamps.
 *
 * Cache / speculative look-ahead / replay budget live in `voice/cache.mjs`.
 * Both `planPassage` and `speakChunk` accept one shared `deps` object (eliminating
 * 14-arg and 19-arg parameter lists and double-wrapped `worker.render`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import sanitize from 'sanitize-filename';
import { storyStamp } from '../../storage-core.mjs';
import { readHeaderSync } from '../../story-files.mjs';
import { isSafeRegularFileUnderSync } from '../../util.mjs';
import { matchSayLine, parseSayLine, wordBoundaryRegex } from '../../../shared/lib/text.js';
import { DELIVERY_TO_SLOT, STANDARD_DELIVERY_SLOTS_BY_KEY } from '../../../shared/lib/voice-traits.js';
import { anySignal, raceAbort } from '../llm-backend.mjs';
import { defaultAnchors, storybookPerformance } from './anchors.mjs';
import { resolveArchetypeSpec } from './archetypes.mjs';
import { isArchetypeRecipe, narrator, narration, resolveNarratorVoice, synthesisRequest } from './design.mjs';
import {
    PLAYER, deliveries, styles, parsePassage, literalSpans, splitSpeech, withReactions,
    resolveSpeaker, startAttribution, speechChunks, speechJoins, applyMoodDeliveries,
    LOOKBACK, ARCHETYPE_HISTORY, sceneBreak, priorStamp,
    recentArchetypeSpeakers, automaticArchetype,
} from './script.mjs';
import { spokenLine, withBreath, silentRefWav, SpeechError } from './presets.mjs';
import { previousConversation, toneJobs, continuingDelivery } from './apple.mjs';

/* ================================================================== */
/* Story/Book Context, Stamps & Passage Casting                       */
/* ================================================================== */
export const CAST_RETRY = Symbol('cast_retry');
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const safe = s => typeof s === 'string' && !!s && sanitize(s) === s;
export const check = value => { if (!value) throw new Error('Unavailable'); return value; };
export const marker = m => !m?.is_user && !m?.is_system && m?.mes?.trim() && m.extra?.depart_voice_turn;
export const lookup = (speaker, rows) => resolveSpeaker({ kind: 'dialogue', confirmed: true, speaker }, rows);
export const target = ({ book, key, entry, revision }) => ({ book, key, uid: entry.uid, revision });

function pronounce(text, name, pronunciation) {
    if (!pronunciation) return text;
    return text.replace(wordBoundaryRegex(name, 'igu'), () => pronunciation);
}

const CONTEXT_HISTORY = 2 * LOOKBACK - 1;
export function speechContext(jsonl, index) {
    const lines = String(jsonl || '').split(/\r?\n/).filter(line => line.trim());
    if (!lines.length) return [];
    if (index && typeof index === 'object' && Number.isSafeInteger(index.tail) && index.tail > 0) {
        const start = Math.max(0, lines.length - index.tail);
        const chat = new Array(lines.length);
        for (let i = start; i < lines.length; ++i) chat[i] = JSON.parse(lines[i]);
        return chat;
    }
    if (index === undefined) return lines.map(line => JSON.parse(line));
    const end = index + 1;
    if (!Number.isSafeInteger(index) || index < 0 || end >= lines.length) return [];
    const chat = [];
    for (let i = Math.max(1, index - CONTEXT_HISTORY); i <= end; ++i) chat[i] = JSON.parse(lines[i]);
    return chat;
}

export function header(file) {
    return readHeaderSync(file)?.chat_metadata;
}

function extractBookRows(book, data) {
    const parsed = [];
    for (const entry of Object.values(data?.entries || {})) {
        if (entry?.depart_type !== 'character' || entry.uid == null || typeof entry.comment !== 'string' || !entry.comment.trim()) continue;
        const stable = /^[a-f0-9-]{36}$/i.test(entry.depart_speaker_id || '') ? entry.depart_speaker_id : [entry.uid, entry.comment.trim().toLowerCase()];
        parsed.push({ book, key: hash([book, stable]).slice(0, 32), entry, revision: hash(entry) });
    }
    return parsed;
}

function extraBookNames(ctx) {
    return Array.isArray(ctx.meta?.depart?.extraBooks) ? ctx.meta.depart.extraBooks : [];
}

function activeBookNames(ctx) {
    const own = ctx.held?.book || ctx.meta.book;
    return new Set([own, ...extraBookNames(ctx), ...(ctx.meta.depart?.isolate ? [] : ctx.books)]);
}

export function resolveDirectTtsDelivery(slotKey, worldRules = null, { mapAlias = false } = {}) {
    const key = slotKey && mapAlias && Object.hasOwn(DELIVERY_TO_SLOT, slotKey) ? DELIVERY_TO_SLOT[slotKey] : (slotKey || '');
    const stdMeta = key && Object.hasOwn(STANDARD_DELIVERY_SLOTS_BY_KEY, key) ? STANDARD_DELIVERY_SLOTS_BY_KEY[key] : null;
    const customMeta = (!stdMeta && key && Array.isArray(worldRules?.voiceDeliveries))
        ? worldRules.voiceDeliveries.find(d => d?.key === key)
        : null;
    return {
        moodHint: stdMeta?.openaiMoodHint || customMeta?.instructHint || '',
        speedNudge: stdMeta?.openaiSpeedNudge || 1.0,
    };
}

export function readRows(ctx) {
    const rows = [];
    const own = ctx.held?.book || ctx.meta.book;
    for (const book of activeBookNames(ctx)) {
        if (!safe(book)) continue;
        const heldData = ctx.held?.books.get(book) || ctx.held?.shared.get(book)?.data;
        if (heldData) {
            rows.push(...extractBookRows(book, heldData));
            continue;
        }
        if (ctx.held && book === own) continue;
        const file = path.join(ctx.dirs.worlds, sanitize(book + '.json'));
        if (!isSafeRegularFileUnderSync(ctx.dirs.worlds, file)) {
            ctx.bookCache?.delete(file);
            continue;
        }
        const stamp = storyStamp(file);
        if (stamp === 'missing') {
            ctx.bookCache?.delete(file);
            continue;
        }
        const cached = ctx.bookCache?.get(file);
        if (cached && cached.stamp === stamp) {
            rows.push(...cached.rows);
            continue;
        }
        const parsed = extractBookRows(book, JSON.parse(fs.readFileSync(file, 'utf8')));
        if (ctx.bookCache) {
            if (ctx.bookCache.size >= 48 && !ctx.bookCache.has(file)) ctx.bookCache.clear();
            ctx.bookCache.set(file, { stamp, rows: parsed });
        }
        rows.push(...parsed);
    }
    return rows;
}

export function voiceStateStamp(ctx) {
    const rulesHash = hash(ctx.meta?.depart?.worldRules ?? null).slice(0, 12);
    const snap = ctx.session?.snapshot?.();
    const voicePrefsHash = snap ? hash([snap.narratorPreset || '', snap.playerMode || 'inherit', snap.autoVariety !== false]).slice(0, 8) : '';
    if (ctx.held) {
        const revs = [...ctx.held.bookRevisions].map(([name, rev]) => `${name}:${rev}`).join(',');
        const extraStamps = extraBookNames(ctx).filter(safe).map(b => `${b}=${storyStamp(path.join(ctx.dirs.worlds, sanitize(b + '.json')))}`).join('|');
        return `try:${ctx.held.version}:${revs}:${ctx.saveSeq || 0}:${rulesHash}:${voicePrefsHash}:${extraStamps}`;
    }
    const books = [];
    for (const book of activeBookNames(ctx)) {
        if (!safe(book)) continue;
        books.push(`${book}=${storyStamp(path.join(ctx.dirs.worlds, sanitize(book + '.json')))}`);
    }
    return `file:${storyStamp(ctx.key)}:${ctx.saveSeq || 0}:${rulesHash}:${voicePrefsHash}:${books.join('|')}`;
}

export function findCard(ctx, rows, id) {
    const matches = rows.filter(r => ctx.session.speakerId(r.entry.comment) === id);
    if (matches.length !== 1 || rows.filter(r => r.key === matches[0].key).length > 1) return null;
    return matches[0];
}

const sayDelivery = (m) => {
    if (!m?.is_user) return '';
    const tone = parseSayLine(m.mes)?.tone || m.extra?.depart_steer || '';
    return styles.includes(tone) ? tone : '';
};
export const passageStamp = m => hash([!!m.is_user, m.mes, sayDelivery(m)]);

export function passage(message, mode, reactionMask = null, worldRules = null) {
    check(message?.mes && !message.is_system);
    if (!message.is_user) {
        const spans = splitSpeech(message.mes, worldRules);
        return mode === 'narrator' ? spans : withReactions(spans, reactionMask ? { replay: reactionMask } : null);
    }
    const spoken = matchSayLine(message.mes);
    check(mode !== 'narrator' && spoken);
    const spans = splitSpeech('You: ' + spoken, worldRules);
    check(spans.length === 1 && spans[0].speaker === PLAYER);
    const selected = sayDelivery(message);
    if (selected) spans[0].style = selected;
    return spans;
}

export function speakers(ctx, spans, rows, playerName = '') {
    const ids = [];
    const player = playerName.normalize('NFC').trim().toLowerCase();
    for (const s of spans) {
        if (!s.speaker || s.speaker === PLAYER) continue;
        const resolved = lookup(s.speaker, rows);
        if (!resolved) { s.speaker = ''; continue; }
        if (player && !resolved.card && (resolved.identity === player || resolved.identity === player.split(/\s+/)[0])) {
            s.speaker = PLAYER;
            continue;
        }
        const id = ctx.session.speakerId(resolved.identity);
        const name = resolved.card ? findCard(ctx, rows, id)?.entry.comment : s.speaker;
        if (!name) { s.speaker = ''; continue; }
        s.speaker = id;
        ctx.labels.set(id, name);
        ids.push(id);
    }
    return ids;
}

export function passageCast(ctx, chat, index, rows, defaults, thirdPersonSpeakers, playerName, hasPlayer, prevConvFn, worldRules = null) {
    const message = chat[index + 1];
    const profile = hash([playerName, hasPlayer, defaults, rows.map(r => [r.key, r.revision])]);
    const keyAt = i => hash([i, profile, priorStamp(chat, i), passageStamp(chat[i + 1])]);
    const key = keyAt(index);
    const parts = parsePassage(message.mes, worldRules);
    const reset = parts.some(s => !s.dialogue && sceneBreak.test(s.text));
    const scene = reset ? { prior: new Map() } : ctx.history.recent(chat, index, profile, keyAt, id => ctx.labels.get(id));
    const cached = ctx.history.get(index, key);
    let settings;
    if (cached) {
        let n = 0;
        const spans = literalSpans(parts);
        for (const span of spans) if (span.dialogue) {
            const id = cached[n++].id;
            span.speaker = id === PLAYER ? id : ctx.labels.get(id);
        }
        if (!spans.some(s => s.dialogue && !s.speaker)) {
            settings = { spans, unresolved: () => false, decisions: () => cached };
        }
    }
    if (!settings) {
        let prior = chat[index];
        if (prior?.is_user && !prior.is_system && matchSayLine(prior.mes) !== null) prior = chat[index - 1];
        settings = startAttribution(parts, {
            rows, defaults, thirdPersonSpeakers, player: hasPlayer, scene, worldRules,
            prior: !reset && !prior?.is_user && !prior?.is_system ? prior?.mes : undefined,
        });
    }
    const { spans } = settings;
    function finalize(publish) {
        const decisions = settings.decisions();
        const reactionMask = [];
        const playerLower = String(playerName || '').normalize('NFC').trim().toLowerCase();
        const playerFirst = playerLower ? playerLower.split(/\s+/)[0] : '';
        const canonSpeaker = (s) => {
            if (!s) return '';
            if (s === PLAYER) return PLAYER;
            const resolved = lookup(s, rows);
            if (!resolved) return '';
            if (playerLower && !resolved.card && (resolved.identity === playerLower || resolved.identity === playerFirst)) {
                return PLAYER;
            }
            return resolved.identity;
        };
        const sameSpeaker = (spanSpeaker, reactionSpeaker) => {
            if (spanSpeaker === reactionSpeaker) return true;
            const a = canonSpeaker(spanSpeaker);
            const b = canonSpeaker(reactionSpeaker);
            return !!(a && b && a === b);
        };
        const output = withReactions(spans, { record: reactionMask, sameSpeaker });
        const ids = speakers(ctx, output, rows, playerName);
        if (publish && !cached && !settings.unresolved()) {
            for (const d of decisions) {
                if (!d.listener) continue;
                const match = lookup(d.listener, rows);
                d.listener = match && ctx.session.speakerId(match.identity);
            }
            ctx.history.remember(index, key, profile, output, decisions);
        }
        return { spans: output, ids, decisions, reactionMask };
    }
    return {
        key, scene, spans, unresolved: settings.unresolved, finalize,
        finish: infer => settings.finish(infer, reset ? '' : prevConvFn(chat, index, scene.prior,
            scene.active?.length ? 3 : LOOKBACK, worldRules)),
    };
}

export function encode(reference) {
    const wav = reference.audio.toString('base64');
    reference.audio.fill(0);
    return { wav, ticket: reference.ticket };
}

function tagJob(ctx, job) {
    return { ...job, _user: ctx.user || '', _tryId: ctx.tryId || '', _ctxKey: ctx.key || '' };
}

function renderTagged(worker, ctx, job, signal, piece) {
    return worker.render(tagJob(ctx, job), signal, piece);
}

function disposeNarratorEntry(entry, { abortNow = false } = {}) {
    if (!entry) return;
    entry.disposed = true;
    if (abortNow || entry.waiters === 0) entry.controller.abort();
    if (entry.waiters === 0 && entry.audio) {
        entry.audio.fill(0);
        entry.audio = null;
    }
}

function getNarratorCache(ctx) {
    if (!ctx.narratorCache) {
        const cache = new Map();
        ctx.narratorCache = cache;
        ctx.lifetime.signal.addEventListener('abort', () => {
            for (const entry of cache.values()) disposeNarratorEntry(entry, { abortNow: true });
            cache.clear();
        }, { once: true });
    }
    return ctx.narratorCache;
}

function evictOldestNarrators(cache, maxSize) {
    while (cache.size > maxSize) {
        const oldestKey = cache.keys().next().value;
        const oldEntry = cache.get(oldestKey);
        cache.delete(oldestKey);
        disposeNarratorEntry(oldEntry);
    }
}

async function readNarratorAudio(entry, signal) {
    entry.waiters++;
    try {
        const buf = await raceAbort(entry.promise, signal);
        signal.throwIfAborted();
        if (!buf) throw new SpeechError('voice_stopped');
        return Buffer.from(buf);
    } finally {
        entry.waiters--;
        if (entry.disposed && entry.waiters === 0) disposeNarratorEntry(entry);
    }
}

const findChoice = (choices, allChoices, id) => choices.find(c => c.id === id) || allChoices?.find(c => c.id === id);
const presetRef = (p, withTranscript = false) => ({
    audio: p.read(),
    ...(withTranscript ? { transcript: p.transcript } : {}),
    preset: p.id,
    recipe: { seed: p.seed },
});

function zeroDeliveryTakes(reference) {
    if (!reference?.deliveryTakes) return;
    for (const dt of Object.values(reference.deliveryTakes)) dt?.audio?.fill?.(0);
    reference.deliveryTakes = null;
}

function getOrCreateNarratorEntry(ctx, narrSpec, worker, anchors) {
    const cache = getNarratorCache(ctx);
    let entry = cache.get(narrSpec.key);
    if (entry) return entry;
    if (ctx.lifetime.signal.aborted) throw ctx.lifetime.signal.reason;
    evictOldestNarrators(cache, 3);
    const controller = new AbortController();
    const task = worker.directTts ? silentRefWav()
        : (narrSpec.isDefault
            ? (anchors.readStorybook('narrator') || renderTagged(worker, ctx, narrSpec.request || narration, controller.signal))
            : ctx.render(narrSpec.request, controller.signal));
    entry = { controller, promise: null, audio: null, waiters: 0, disposed: false };
    entry.promise = Promise.resolve(task).then(buf => {
        if (entry.disposed && entry.waiters === 0) { buf?.fill?.(0); return null; }
        entry.audio = buf;
        return buf;
    }, error => {
        if (cache.get(narrSpec.key) === entry) cache.delete(narrSpec.key);
        throw error;
    });
    entry.promise.catch(() => {});
    cache.set(narrSpec.key, entry);
    return entry;
}

function applyClipPronunciations(line, rows, choices, session, preferred) {
    for (const row of rows) {
        if (row.entry.disable || !line.toLowerCase().includes(row.entry.comment.toLowerCase())) continue;
        const pronunciation = session.info(session.speakerId(row.entry.comment)).pronunciation;
        line = pronounce(line, row.entry.comment, pronunciation);
    }
    for (const p of choices) {
        if (!p.defaultFor || !p.pronunciation) continue;
        const match = lookup(p.defaultFor, rows);
        if (!match) continue;
        const id = session.speakerId(match.identity);
        if (preferred(id) !== p || session.info(id).attached) continue;
        line = pronounce(line, p.defaultFor, p.pronunciation);
    }
    return line;
}

function buildDirectTtsVoiceHint(worker, { ctx, session, worldRules, anchors, chunk, reference, archSpec, preset, style, getNarrSpec }) {
    if (!worker.directTts) return undefined;
    let instruct = '';
    if (reference.recipe?.version) {
        try { instruct = synthesisRequest(reference.recipe, archSpec, anchors).instruct || ''; } catch { instruct = ''; }
    }
    if (!instruct && (!chunk.speaker || !reference.preset)) instruct = getNarrSpec().request?.instruct || '';
    const { moodHint, speedNudge } = resolveDirectTtsDelivery(style, worldRules, { mapAlias: true });
    if (moodHint) instruct = [instruct, moodHint].filter(Boolean).join(' ').slice(0, 800);
    const baseSpeed = Number.isFinite(reference.recipe?.speed) ? reference.recipe.speed : 1.0;
    const effectiveSpeed = Math.round(Math.min(1.35, Math.max(0.75, baseSpeed * speedNudge)) * 100) / 100;
    return {
        instruct,
        ttsVoice: reference.recipe?.ttsVoice || '',
        speed: effectiveSpeed,
        autoVariety: session.getAutoVariety?.() !== false,
        seed: reference.recipe?.seed,
        preset: preset?.id || reference.preset || '',
        speaker: chunk.speaker && chunk.speaker !== PLAYER ? (ctx.labels.get(chunk.speaker) || '') : '',
        ...(reference.recipe?.archetype ? { archetype: reference.recipe.archetype } : {}),
        ...(reference.recipe?.subtype ? { subtype: reference.recipe.subtype } : {}),
    };
}

/* ================================================================== */
/* Passage Planning (`planPassage`) & Synthesis (`speakChunk`)        */
/* ================================================================== */
export async function planPassage({ ctx, body, signal, draft, deps }) {
    const {
        rows, choices, player, playerDefault = null, preferred, live, busy, shareCast, castPassage, predict, worldRules = null,
    } = deps;
    const { session } = ctx;
    const { index, mode } = body;
    check(Number.isSafeInteger(index) && index >= 0 && ['full', 'dialogue', 'narrator'].includes(mode));
    const playerMode = session.getPlayerMode?.() || 'inherit';
    const hasStoryPlayer = playerMode !== 'off' && Boolean(session.info?.('@player')?.attached);
    const effectiveHasPlayer = playerMode !== 'off' && Boolean(hasStoryPlayer || playerDefault || player);
    const chat = ctx.read(index);
    const message = chat[index + 1];
    if (!message || message.mes !== body.expected) throw new SpeechError('voice_passage');
    const stamp = passageStamp(message);
    const prior = priorStamp(chat, index);
    const voiceTone = worldRules?.voiceTone ?? null;
    const thirdPersonSpeakers = !message.is_user && mode !== 'narrator' ? recentArchetypeSpeakers(chat, index, worldRules) : new Map();
    let spans, castPrior, decisions, scene, reactionMask = null, retryCast = false;
    if (message.is_user || mode === 'narrator') {
        spans = passage(message, mode, null, worldRules);
        if (mode === 'narrator') for (const span of spans) span.speaker = '';
    } else {
        let name = ctx.meta.depart?.playerName;
        if (!name && effectiveHasPlayer) {
            name = chat.slice(Math.max(1, index - ARCHETYPE_HISTORY), index + 2).findLast(m => m?.is_user && !m.is_system)?.name;
            if (!name && index > ARCHETYPE_HISTORY) {
                name = ctx.read().slice(1, index + 2).findLast(m => m?.is_user && !m.is_system)?.name;
            }
        }
        const defaults = choices.map(p => p.defaultFor).filter(Boolean);
        const playerName = effectiveHasPlayer && typeof name === 'string' ? name : '';
        if (!draft) ctx.roster = { defaults, playerName, hasPlayer: effectiveHasPlayer };
        const task = passageCast(ctx, chat, index, rows, defaults, thirdPersonSpeakers, playerName, effectiveHasPlayer, previousConversation, worldRules);
        scene = task.scene;
        if (!ctx.held && !draft && task.unresolved()) {
            const replaying = ctx.replay.contains(m => m.index === index && m.stamp === stamp && m.mode === mode);
            const warm = (mode === 'full' && !task.spans[0]?.dialogue) ||
                (effectiveHasPlayer && task.spans.some(s => s.dialogue && s.speaker === PLAYER));
            const current = () => {
                const latest = ctx.read(index);
                const line = latest[index + 1];
                return line && !line.is_system && passageStamp(line) === stamp && priorStamp(latest, index) === prior;
            };
            await task.finish(async request => {
                const cast = await shareCast(ctx, task.key, signal,
                    lifetime => castPassage(ctx, request, lifetime, warm && !replaying, current));
                if (cast === CAST_RETRY) {
                    retryCast = true;
                    return null;
                }
                return cast;
            });
            live();
            if (!current()) throw new SpeechError('voice_passage');
        }
        const result = task.finalize(!draft);
        ({ spans, decisions, reactionMask } = result);
        if (decisions.some(d => d.source === 'helper' || d.source === 'history')) castPrior = prior;
        if (!draft && ctx.latest?.index === index && ctx.latest.tag === marker(message)) {
            ctx.session.confirmSpeakers(ctx.latest.turn, result.ids);
        }
    }
    live();
    const expressive = new Map();
    if (mode !== 'narrator') {
        if (effectiveHasPlayer && !hasStoryPlayer && !playerDefault && player?.styles && spans.some(s => s.speaker === PLAYER)) expressive.set(PLAYER, player.id);
        else if (effectiveHasPlayer && spans.some(s => s.speaker === PLAYER)) expressive.set(PLAYER, '@auto');
        for (const p of choices) {
            if (!p.styles || !p.defaultFor || p.forPlayer) continue;
            const match = lookup(p.defaultFor, rows);
            if (!match) continue;
            const id = session.speakerId(match.identity);
            if (preferred(id) !== p || !spans.some(s => s.speaker === id)) continue;
            const info = session.info(id);
            if (!info.attached || info.preset === p.id) expressive.set(id, p.id);
        }
        if (worldRules?.voiceArchetypes?.enabled) {
            const snapRecipes = session.snapshot().recipes;
            for (const id of new Set(spans.map(s => s.speaker).filter(s => s && s !== PLAYER && !expressive.has(s)))) {
                const label = ctx.labels.get(id);
                if (!label) continue;
                const row = findCard(ctx, rows, id);
                if (row?.entry.disable) continue;
                const info = session.info(id);
                const prevRecipe = snapRecipes.find(r => r.id === id)?.recipe;
                if (info.attached && !isArchetypeRecipe(prevRecipe)) continue;
                const auto = !info.attached ? automaticArchetype(label, row?.entry, chat, index, prevRecipe, worldRules) : null;
                const spec = auto?.spec || resolveArchetypeSpec(prevRecipe, worldRules.voiceArchetypes);
                const cuePreset = spec?.dramaticPreset && choices.find(p => p.id === spec.dramaticPreset && p.styles);
                if (cuePreset) expressive.set(id, cuePreset.id);
            }
        }
        // Enable zero-Apple deterministic delivery (Layer A + saved Layer B Delivery Takes) for all remaining speakers.
        for (const id of new Set(spans.map(s => s.speaker).filter(s => s && !expressive.has(s)))) {
            expressive.set(id, '@auto');
        }
    }
    if (!message.is_user && mode !== 'narrator') {
        applyMoodDeliveries(spans, { worldRules, findRow: (id) => (id !== PLAYER ? findCard(ctx, rows, id) : null) });
    }
    const carried = !message.is_user && continuingDelivery(chat, index, spans, expressive, scene?.prior, voiceTone, worldRules);
    if (carried) {
        castPrior = prior;
        for (const [i, style] of carried) spans[i].style = style;
    }
    const sources = [];
    const chunks = speechChunks(spans, mode, expressive, sources);
    const token = randomUUID();
    const plan = { index, stamp, castPrior, carried, mode, expressive, thirdPersonHash: hash([...thirdPersonSpeakers]), speakers: spans.map(s => s.speaker), reactionMask, expires: Date.now() + 300000 };
    if (!draft && typeof body.turn === 'string' && /^[\w-]{6,64}$/.test(body.turn)) plan.turn = body.turn;
    plan.styles = new Map();
    while (ctx.plans.size >= 4) {
        const oldest = ctx.plans.keys().next().value;
        ctx.plans.get(oldest).tone?.abort();
        ctx.plans.delete(oldest);
    }
    ctx.plans.set(token, plan);
    const appleExpressive = new Map([...expressive].filter(([, v]) => v && v !== '@auto'));
    if (!ctx.held && !draft && !message.is_user && appleExpressive.size && !busy()) {
        const jobs = toneJobs(chat, index, spans, chunks, sources, appleExpressive, scene?.prior, voiceTone, worldRules);
        if (jobs.length) {
            plan.prior = priorStamp(chat, index);
            predict(ctx, plan, jobs);
        }
    }
    const casting = mode === 'narrator' ? 'narrator' : !spans.some(s => s.dialogue) ? 'prose'
        : spans.some(s => s.dialogue && !s.speaker) ? 'unresolved' : 'assigned';
    const evidence = casting !== 'assigned' ? undefined
        : decisions?.some(d => d.source === 'helper') ? 'inferred'
        : decisions?.some(d => d.source !== 'explicit') ? 'context' : 'explicit';
    const playerDisplay = String(ctx.meta.depart?.playerName || '').trim() || 'You';
    const parts = chunks.map(c => {
        if (!c.speaker) return { kind: 'narrator', label: 'Narrator', speakerId: '@narrator' };
        if (c.speaker === PLAYER) return { kind: 'player', label: playerDisplay, speakerId: PLAYER };
        const label = ctx.labels.get(c.speaker) || 'Character';
        const row = findCard(ctx, rows, c.speaker);
        return {
            kind: 'character',
            label,
            speakerId: c.speaker,
            ...(row?.entry?.uid !== undefined ? { cardUid: Number(row.entry.uid), cardBook: row.book } : {}),
        };
    });
    return {
        token, count: chunks.length, hasPlayer: effectiveHasPlayer, joins: speechJoins(chunks),
        parts, casting, evidence, ...(retryCast && casting === 'unresolved' ? { retryCast: true } : {}),
    };
}

export async function speakChunk({ ctx, body, signal, draft, emit, deps }) {
    const {
        rows, choices, allChoices = null, player, readPlayerDefault = null, options, preferred, live, design,
        busy, worker, ahead, worldRules = null, cancelPreseed = null, anchors = defaultAnchors,
    } = deps;
    const { session, store } = ctx;
    const plan = ctx.plans.get(body.token);
    if (!plan || plan.expires <= Date.now()) throw new SpeechError('voice_expired');
    check(Number.isSafeInteger(body.part));
    const chat = ctx.read(plan.index);
    const source = chat[plan.index + 1];
    if (!source || passageStamp(source) !== plan.stamp) throw new SpeechError('voice_passage');
    if (plan.castPrior) check(priorStamp(chat, plan.index) === plan.castPrior);
    if (plan.mode !== 'narrator' && !source.is_user && hash([...recentArchetypeSpeakers(chat, plan.index, worldRules)]) !== plan.thirdPersonHash) {
        throw new SpeechError('voice_passage');
    }
    const playerMode = session.getPlayerMode?.() || 'inherit';
    const spans = passage(source, plan.mode, plan.reactionMask, worldRules);
    spans.forEach((span, i) => { span.speaker = plan.speakers[i]; });
    if (!source.is_user && plan.mode !== 'narrator') {
        applyMoodDeliveries(spans, { worldRules, findRow: (id) => (id !== PLAYER ? findCard(ctx, rows, id) : null) });
    }
    if (plan.carried) for (const [i, style] of plan.carried) spans[i].style = style;
    const parts = speechChunks(spans, plan.mode, plan.expressive);
    const chunk = check(parts[body.part]);
    let reactionLine;
    plan.expires = Date.now() + 300000;
    const narratorPreset = session.getNarratorPreset?.() || '';
    const narrSpec = resolveNarratorVoice(worldRules, anchors, { narratorPreset });
    if (draft) {
        if (chunk.reaction || (chunk.style === 'scream' && /^a+h+[!?.…—]*$/i.test(chunk.text))) return;
        const first = spans.find(s => !s.reaction && (plan.mode !== 'dialogue' || s.dialogue));
        if (plan.mode !== 'narrator' && first?.dialogue && !first.speaker) return;
        return renderClip(signal);
    }
    const narrInfo = session.info?.('@narrator') || null;
    const playerInfo = session.info?.('@player') || null;
    const userPlayerMeta = (!playerInfo?.attached && playerMode !== 'off' && typeof readPlayerDefault === 'function')
        ? readPlayerDefault({ includeAudio: false })
        : null;
    const hasCustomPlayer = playerMode === 'off' || Boolean(playerInfo?.attached || userPlayerMeta);
    if (chunk.reaction || (chunk.style === 'scream' && /^a+h+[!?.…—]*$/i.test(chunk.text))) {
        live();
        const id = chunk.speaker;
        const p = id === PLAYER ? (hasCustomPlayer ? null : player) : preferred(id);
        const saved = id !== PLAYER && session.info(id);
        if (p && p.id === plan.expressive.get(id) && (!saved?.attached || saved.preset === p.id)) {
            const reaction = p.styles?.[chunk.style];
            if (id === PLAYER) reactionLine = reaction?.reactionLine;
            const read = reaction?.readReaction;
            if (!reactionLine && read) {
                try { return encode({ audio: read() }); } catch { /* keep reading */ }
            }
        }
        if (chunk.reaction && !reactionLine) return { skipped: true };
    }
    const meta = { index: plan.index, stamp: plan.stamp, mode: plan.mode };
    const prior = priorStamp(chat, plan.index);
    const words = chunk.text.toLowerCase();
    const applies = ({ entry }) => (chunk.speaker && chunk.speaker === session.speakerId(entry.comment)) ||
        words.includes(entry.comment.toLowerCase());
    const revisions = list => list.filter(applies).map(r => r.revision);
    const revision = hash(revisions(rows));
    const customVoiceStamp = hash([
        narrSpec.key,
        narrInfo?.recipe || null,
        narrInfo?.deliveryTakes || null,
        playerMode,
        playerInfo?.recipe || null,
        playerInfo?.deliveryTakes || null,
        userPlayerMeta?.updatedAt || 0,
    ]).slice(0, 16);
    const key = narrSpec.isDefault && !narrInfo?.attached && !playerInfo?.attached && !userPlayerMeta && playerMode === 'inherit'
        ? hash([meta, body.part, chunk, prior, plan.thirdPersonHash, revision, choices])
        : hash([meta, body.part, chunk, prior, plan.thirdPersonHash, revision, choices, customVoiceStamp]);
    const result = await ctx.replay.read(key, meta, signal, renderClip);
    live();
    return result;

    async function renderClip(clipSignal) {
        const clipLive = () => { clipSignal.throwIfAborted(); check(ctx.current()); };
        if (!draft) cancelPreseed?.(chunk.speaker || '');
        const owned = { reference: null, audio: null, identity: null, wav: null };
        const getNarrSpec = () => narrSpec;

        async function resolveClipReference() {
            if (chunk.speaker === PLAYER) {
                if (playerMode !== 'off') {
                    const storyPlayer = session.readSpecial?.('@player', { includeTakes: true });
                    const userDef = !storyPlayer && typeof readPlayerDefault === 'function' ? readPlayerDefault({ includeAudio: true }) : null;
                    if (storyPlayer) owned.reference = storyPlayer;
                    else if (userDef) owned.reference = { audio: userDef.audio || (worker.directTts ? silentRefWav() : null), recipe: userDef.recipe, transcript: userDef.transcript || '', attached: true };
                    else if (player) owned.reference = presetRef(player);
                }
            } else if (chunk.speaker) {
                const id = chunk.speaker;
                const row = findCard(ctx, rows, id);
                if (!row?.entry.disable && lookup(ctx.labels.get(id), rows)) {
                    const previous = session.info(id);
                    const preset = !previous.attached && preferred(id);
                    const prevRecipe = options.recipes.find(r => r.id === id)?.recipe;
                    try {
                        if (preset) owned.reference = presetRef(preset);
                        else if (draft) owned.reference = session.listen(id);
                        else {
                            ctx.hasVoices = true;
                            const label = ctx.labels.get(id);
                            const auto = !previous.attached && automaticArchetype(label, row?.entry, chat, plan.index, prevRecipe, worldRules);
                            owned.reference = await session.forPlayback(id, design(row?.entry, '', label + ' speaking. ' + source.mes.slice(0, 480)), auto);
                        }
                    } catch { /* fall back to narration */ }
                    clipLive();
                    if (!draft && !preset && owned.reference && !owned.reference.attached && (!previous.remembered ||
                        owned.reference.recipe.archetype !== prevRecipe?.archetype ||
                        owned.reference.recipe.subtype !== prevRecipe?.subtype)) store?.checkpoint();
                }
            } else {
                // Narrator chunk: check per-story custom `@narrator` override first.
                const customNarr = session.readSpecial?.('@narrator', { includeTakes: true });
                if (customNarr) owned.reference = customNarr;
            }
            const combined = anySignal([ctx.lifetime.signal, clipSignal]);
            const keep = !!owned.reference || !chunk.speaker;
            if (!draft && owned.reference && !owned.reference.attached && !owned.reference.preset && chunk.speaker) meta.temporary = chunk.speaker;
            if (!owned.reference) {
                const spec = getNarrSpec();
                if (!spec.isDefault && spec.preset) {
                    const np = findChoice(choices, allChoices, spec.preset);
                    if (np) owned.reference = presetRef(np, true);
                }
                if (draft && !owned.reference) {
                    if (chunk.speaker) return null;
                    if (spec.isDefault) {
                        const sbAudio = anchors.readStorybook('narrator');
                        if (!sbAudio) return null;
                        owned.reference = { audio: sbAudio, transcript: spec.request.text, recipe: narrator };
                    } else {
                        const cachedNarr = ctx.narratorCache?.get(spec.key);
                        if (!cachedNarr) return null;
                        owned.reference = { audio: await readNarratorAudio(cachedNarr, combined), transcript: spec.request.text, recipe: spec.recipe };
                    }
                }
                if (!owned.reference) {
                    const entry = getOrCreateNarratorEntry(ctx, spec, worker, anchors);
                    owned.reference = { audio: await readNarratorAudio(entry, combined), transcript: spec.request.text, recipe: spec.recipe };
                }
            }
            // Handle WAV-less OpenAI-TTS custom recipes safely on MLX/OpenAI-TTS.
            if (!owned.reference.audio) {
                if (worker.directTts) owned.reference.audio = silentRefWav();
                else if (owned.reference.recipe) owned.reference.audio = await ctx.render(synthesisRequest(owned.reference.recipe, null, anchors), combined);
            }
            clipLive();
            return { keep, combined };
        }

        async function prepareClipJob(line, combined) {
            const { reference } = owned;
            owned.audio = reference.audio;
            const preset = reference.preset ? check(findChoice(choices, allChoices, reference.preset)) : null;
            if (reference.attached && preset?.referenceHash && createHash('sha256').update(owned.audio).digest('hex') !== preset.referenceHash) {
                owned.audio.fill(0);
                owned.audio = preset.read();
            }
            const archSpec = !preset && isArchetypeRecipe(reference.recipe) ? resolveArchetypeSpec(reference.recipe, worldRules?.voiceArchetypes) : null;
            const cueSource = preset || (archSpec?.dramaticPreset ? choices.find(p => p.id === archSpec.dramaticPreset && p.styles) : null);
            let take = preset;
            const eligible = cueSource && plan.expressive.get(chunk.speaker) === cueSource.id;
            let style = chunk.style;
            if (eligible && !style && plan.prior && !plan.tone?.signal.aborted && priorStamp(chat, plan.index) === plan.prior) {
                if (plan.tone && !plan.styles.has(body.part)) {
                    const cold = worker.prepareBase?.(combined);
                    if (cold) { await cold; clipLive(); }
                }
                if (!plan.tone?.signal.aborted) style = plan.styles.get(body.part);
            }
            // 1) Check preset / archetype dramatic styles first.
            let usedCustomTake = false;
            const allowedStyle = !preset ? (deliveries.includes(style) ? style : undefined) : style;
            const alternate = eligible && allowedStyle && cueSource.styles && Object.hasOwn(cueSource.styles, allowedStyle)
                ? cueSource.styles[allowedStyle]
                : null;
            if (alternate && (preset || alternate.performance?.delivery)) {
                try {
                    const checked = alternate.read();
                    if (alternate.performance?.delivery) owned.identity = owned.audio;
                    else owned.audio.fill(0);
                    owned.audio = checked;
                    take = alternate;
                } catch { /* fallback to normal take */ }
            } else if (style && reference.deliveryTakes) {
                // 2) Route to saved per-character Layer B Delivery Take (exact slot key first, then DELIVERY_TO_SLOT alias).
                const mappedSlot = Object.hasOwn(reference.deliveryTakes, style)
                    ? style
                    : (Object.hasOwn(DELIVERY_TO_SLOT, style) ? DELIVERY_TO_SLOT[style] : '');
                const customTake = mappedSlot && Object.hasOwn(reference.deliveryTakes, mappedSlot)
                    ? reference.deliveryTakes[mappedSlot]
                    : null;
                if (customTake?.audio) {
                    owned.audio.fill(0);
                    owned.audio = Buffer.from(customTake.audio);
                    take = {
                        transcript: customTake.transcript || '',
                        seed: customTake.seed ?? reference.recipe.seed,
                        performance: {
                            temperature: Number.isFinite(customTake.temperature) ? customTake.temperature : 0.78,
                            top_p: 0.95,
                            delivery: style,
                        },
                    };
                    usedCustomTake = true;
                }
            }
            zeroDeliveryTakes(reference);

            // Build Layer A performance parameters when style is active without an explicit take.
            let performance = take?.performance ? { ...take.performance }
                : (reference.recipe === narrator || isArchetypeRecipe(reference.recipe) ? { ...storybookPerformance } : undefined);
            if (style) {
                const layerATemp = style === 'whisper' || style === 'shy' ? 0.70 : style === 'angry' || style === 'excited' ? 0.86 : 0.78;
                performance = { ...(performance || { temperature: layerATemp, top_p: 0.95 }), delivery: style };
            }
            const targetPeak = style === 'whisper' ? (usedCustomTake ? 0.68 : 0.62) : undefined;
            const voiceHint = buildDirectTtsVoiceHint(worker, {
                ctx, session, worldRules, anchors, chunk, reference, archSpec, preset, style, getNarrSpec,
            });
            const job = {
                audio: owned.audio,
                transcript: take?.transcript ?? reference.transcript,
                language: reference.recipe?.language || 'english',
                ...(owned.identity && { identity: owned.identity }),
                ...(reactionLine ?? spokenLine(take, line.slice(0, 450), reference.recipe.seed)),
                ...(performance ? { performance } : {}),
                ...(targetPeak !== undefined ? { target_peak: targetPeak } : {}),
                ...(voiceHint && { voiceHint }),
            };
            const progressive = !body.part && job.text.length >= 32 && Boolean(job.transcript) && !(style === 'sob' && take?.readBreath);
            return { job, progressive, preset, style, take, alternate };
        }

        async function synthesizeClipAudio({ keep, combined, job, progressive, preset, style, take, alternate }) {
            if (draft) {
                clipLive();
                if (!busy()) ahead.stage(draft.owner, draft.turn, plan.stamp, tagJob(draft.owner, job), progressive);
                return;
            }
            let prepared = false;
            let readyAtTap = false;
            let sent = false;
            let verifiedStamp = voiceStateStamp(ctx);
            function checkPassage() {
                clipLive();
                const currentStamp = voiceStateStamp(ctx);
                if (currentStamp === verifiedStamp) return;
                const updated = ctx.read(plan.index);
                const current = updated[plan.index + 1];
                if (!current || current.is_system || passageStamp(current) !== plan.stamp ||
                    priorStamp(updated, plan.index) !== prior || hash(revisions(readRows(ctx))) !== revision ||
                    (plan.mode !== 'narrator' && !source.is_user && hash([...recentArchetypeSpeakers(updated, plan.index, worldRules)]) !== plan.thirdPersonHash)) {
                    throw new SpeechError('voice_passage');
                }
                verifiedStamp = currentStamp;
            }
            const piece = emit && progressive ? pcm => {
                combined.throwIfAborted();
                checkPassage();
                emit(pcm);
                sent = true;
            } : undefined;
            try {
                if (!body.part && plan.turn) {
                    const opening = await ahead.take(ctx, plan.turn, plan.stamp, job, combined, piece);
                    owned.wav = opening?.audio;
                    prepared = !!owned.wav;
                    readyAtTap = !!opening?.readyAtTap;
                }
                if (!owned.wav) {
                    if (sent) throw new SpeechError('voice_stopped');
                    ahead.interrupt();
                    owned.wav = await renderTagged(worker, ctx, job, combined, piece);
                }
            } catch (error) {
                if (sent || !(error instanceof SpeechError) || !['worker_audio', 'worker_exit'].includes(error.code)) throw error;
                clipLive();
                const again = ctx.read(plan.index)[plan.index + 1];
                if (!again || again.is_system || passageStamp(again) !== plan.stamp) throw new SpeechError('voice_passage');
                owned.wav = await renderTagged(worker, ctx, { ...job, seed: error.code === 'worker_audio' ? (job.seed + 1) >>> 0 : job.seed }, combined);
            }
            checkPassage();
            if (preset && style === 'sob' && take === alternate && take?.readBreath
                && !parts.slice(0, body.part).some((prev, i) => prev.speaker === chunk.speaker
                    && (prev.style || plan.styles.get(i)) === 'sob')) {
                owned.wav = withBreath(owned.wav, take);
            }
            const rendered = { audio: owned.wav, keep, prepared, readyAtTap, missingVoice: !keep };
            owned.wav = null;
            return rendered;
        }

        try {
            const resolved = await resolveClipReference();
            if (!resolved) return;
            const line = applyClipPronunciations(reactionLine?.text ?? chunk.text, rows, choices, session, preferred);
            const prepared = await prepareClipJob(line, resolved.combined);
            return await synthesizeClipAudio({ ...resolved, ...prepared });
        } finally {
            zeroDeliveryTakes(owned.reference);
            if (owned.reference?.audio && owned.reference.audio !== owned.audio) owned.reference.audio.fill(0);
            owned.audio?.fill?.(0);
            owned.identity?.fill?.(0);
            owned.wav?.fill?.(0);
        }
    }
}
