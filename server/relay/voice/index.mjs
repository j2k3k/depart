/**
 * Layer 5: Authenticated Voice Relay coordinator.
 *
 * Per-server isolated: instantiates its own anchor registry, preset catalog,
 * shared bounded `StagedPool`, speech worker, replay budget, per-user upload
 * rate limiter, and event-driven idle subscriptions.
 * Never log a request, a prompt, story text, or audio.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sanitize from 'sanitize-filename';
import { storyStamp } from '../../storage-core.mjs';
import { isSafeRegularFileUnderSync } from '../../util.mjs';
import { matchSayLine } from '../../../shared/lib/text.js';
import { NARRATOR_PRESETS } from '../../../shared/lib/voice-traits.js';
import { resolveStoryWorldRules } from '../../../shared/lib/world-rules.js';
import { anySignal, raceAbort } from '../llm-backend.mjs';
import { tenantContext } from '../tenant.mjs';
import { createAnchorRegistry } from './anchors.mjs';
import { archetypeIntroductions, resolveArchetypeSpec } from './archetypes.mjs';
import { applyAutoVarietyTraits, isArchetypeRecipe, voiceFields, localInference } from './design.mjs';
import { listLibrary, readPlayerDefault } from './library.mjs';
import {
    deliveries, styles, splitSpeech, cardDesignRequest, createSceneHistory,
    recentArchetypeSpeakers, automaticArchetype,
} from './script.mjs';
import { createPresetCatalog, SpeechError, ttsRoot as DEFAULT_TTS_ROOT } from './presets.mjs';
import { createSpeechWorker } from './worker.mjs';
import { castBackend, castOnDevice, createCastQueue, createToneClassifier, previousConversation } from './apple.mjs';
import { createLlmCaster } from './cast.mjs';
import { openTryVoices, openSavedVoices, closeTryVoices, tryLifecycle, metadataFile, StagedPool } from './session.mjs';
import { completedText, createVoiceAhead, createReplayBudget } from './cache.mjs';
import { collectBlendSources, handleStudioAction, handleAuditionArchetype, handleLibraryAction, handleUploadVoice } from './studio.mjs';
import {
    safe, check, marker, lookup, speechContext, header,
    readRows, findCard, passageStamp, passageCast, encode,
    planPassage, speakChunk,
} from './playback.mjs';

const LIBRARY_ACTIONS = new Set([
    'library-list', 'library-listen', 'library-save', 'library-load', 'library-rename', 'library-delete',
]);
const STANDALONE_DEFAULT_ACTIONS = new Set(['info', 'listen', 'preview', 'recreate', 'revoice', 'attach', 'detach', 'cancel']);
const UPLOAD_LIMIT_PER_MIN = 10;
const UPLOAD_LIMIT_PER_HOUR = 60;

async function waitUntilCondition(ready, { signal, timeoutMs, sources = [], fallbackPollMs = 150 }) {
    if (ready()) return true;
    if (signal?.aborted) throw signal.reason;
    const activeSources = sources.filter(fn => typeof fn === 'function');
    return new Promise((resolve, reject) => {
        let settled = false;
        const unsubs = [];
        let timer = null;
        let poll = null;
        const cleanup = () => {
            clearTimeout(timer);
            clearInterval(poll);
            signal?.removeEventListener('abort', onAbort);
            for (const u of unsubs) { try { u(); } catch { /* ignore */ } }
        };
        const finish = (ok, err = null) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve(ok);
        };
        const checkReady = () => {
            if (signal?.aborted) return finish(false, signal.reason);
            if (ready()) finish(true);
        };
        const onAbort = () => finish(false, signal.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => finish(ready()), Math.max(1, timeoutMs));
        timer.unref?.();
        for (const sub of activeSources) {
            unsubs.push(sub(checkReady));
        }
        if (!activeSources.length) {
            poll = setInterval(checkReady, fallbackPollMs);
            poll.unref?.();
        }
        checkReady();
    });
}

function createUploadRateLimiter() {
    const users = new Map(); // user -> { hits: number[], active: number }
    return {
        enter(user) {
            const key = String(user || '');
            if (!key) return false;
            const now = Date.now();
            let rec = users.get(key);
            if (!rec) {
                rec = { hits: [], active: 0 };
                users.set(key, rec);
            }
            rec.hits = rec.hits.filter(ts => now - ts < 3600000);
            const lastMin = rec.hits.filter(ts => now - ts < 60000).length;
            if (rec.active >= 1 || lastMin >= UPLOAD_LIMIT_PER_MIN || rec.hits.length >= UPLOAD_LIMIT_PER_HOUR) {
                return false;
            }
            rec.hits.push(now);
            rec.active++;
            return true;
        },
        leave(user) {
            const rec = users.get(String(user || ''));
            if (rec) rec.active = Math.max(0, rec.active - 1);
        },
        evict(user) {
            users.delete(String(user || ''));
        },
        clear() {
            users.clear();
        },
    };
}

export function createVoiceRelay({
    memory, userKey, engine = null, llm = null, storyEvents = null, tts = {},
    busy = () => false,
    llmBusy = busy,
    onIdle = engine?.onIdle,
    onNeedGpu = null,
    canPrime,
    worker = createSpeechWorker(busy, { canPrime, onIdle, onNeedGpu, ...tts }),
    infer = localInference,
    catalog,
    classify,
    cast,
    replayFree,
    preseedDelayMs = 1200,
}) {
    const presetCatalog = catalog ? null : createPresetCatalog(tts?.presetsDir);
    const resolveCatalog = catalog || ((worldRules) => presetCatalog.presets(worldRules));
    const anchors = createAnchorRegistry({ storybookDir: tts?.storybookDir, accentsDir: tts?.accentsDir });
    const ttsRootDir = tts?.root || DEFAULT_TTS_ROOT;
    const useAppleModels = Boolean(tts?.appleModels) && process.platform === 'darwin';
    const appleCast = useAppleModels && castBackend(ttsRootDir, { appleModels: true }) === 'apple';
    const resolveHelperEngine = () => {
        if (llm) {
            const route = llm.resolve('helper');
            return route.ok ? route.engine : null;
        }
        return engine;
    };
    const helperBusy = () => {
        const target = resolveHelperEngine();
        if (target?.isRemote) return false;
        return llmBusy();
    };
    const hasLlmCap = Boolean(engine?.complete || llm?.apiEnabled);
    const llmCast = cast === undefined && hasLlmCap
        ? createLlmCaster({ engine, resolveEngine: resolveHelperEngine, busy: helperBusy })
        : null;
    const castImpl = cast !== undefined
        ? cast
        : appleCast
            ? async (req, sig, opts) => {
                const res = await castOnDevice(req, sig, ttsRootDir);
                if (res || !llmCast || sig?.aborted || opts?.isTry || opts?.tryId) return res;
                return llmCast(req, sig, opts);
            }
            : llmCast;
    const currentCastKind = () => (appleCast ? 'apple' : (resolveHelperEngine()?.complete ? 'llm' : 'lexical'));
    const contexts = new Map();
    const stage = new StagedPool({ startReaper: true });
    const uploadLimiter = createUploadRateLimiter();
    const budget = createReplayBudget({ free: replayFree });
    const ahead = createVoiceAhead(worker);
    const shareCast = createCastQueue();
    const pendingToneByUser = new Map();
    const pendingCastByUser = new Map();
    const pendingPreseedByUser = new Map();
    const generating = Symbol('story generation');

    function cancelPreseed(keepSpeakerId = '', user = undefined) {
        if (user === '') return;
        const users = user != null ? [String(user)] : [...pendingPreseedByUser.keys()];
        for (const u of users) {
            const job = pendingPreseedByUser.get(u);
            if (!job) continue;
            if (keepSpeakerId && job.activeId === keepSpeakerId) continue;
            pendingPreseedByUser.delete(u);
            job.controller.abort();
        }
    }

    function cachedWorldRules(ctx) {
        const raw = ctx.meta?.depart?.worldRules;
        if (ctx._worldRulesCache && ctx._worldRulesCache.ref === raw) return ctx._worldRulesCache.rules;
        const rulesHash = raw ? JSON.stringify(raw) : '';
        if (ctx._worldRulesCache?.hash === rulesHash) {
            ctx._worldRulesCache.ref = raw;
            return ctx._worldRulesCache.rules;
        }
        const rules = resolveStoryWorldRules({ meta: ctx.meta });
        ctx._worldRulesCache = { ref: raw, hash: rulesHash, rules };
        return rules;
    }

    function preferredFor(ctx, rows, choices, id) {
        return choices.find(p => {
            const match = p.defaultFor && lookup(p.defaultFor, rows);
            if (!match || ctx.session.speakerId(match.identity) !== id) return false;
            const literal = p.defaultFor.normalize('NFC').trim().toLowerCase();
            return match.identity === literal || match.identity.startsWith(literal + ' ');
        });
    }

    function schedulePreseed(ctx, lines, index, rows, worldRules, taskIds = []) {
        if (ctx.held || worker.directTts || !worldRules?.voiceArchetypes?.enabled || ctx.lifetime.signal.aborted) return;
        if (worker.available && !worker.available()) return;
        const last = lines[index + 1];
        if (!last || last.is_user || last.is_system || !last.mes) return;

        const choices = resolveCatalog(worldRules);
        const snapRecipes = ctx.session.snapshot().recipes;
        const candidates = [];
        const seenIds = new Set();

        const consider = (name) => {
            if (candidates.length >= 2 || !name) return;
            const m = lookup(name, rows);
            if (!m) return;
            const id = ctx.session.speakerId(m.identity);
            if (seenIds.has(id)) return;
            seenIds.add(id);
            const info = ctx.session.info(id);
            if (info.attached || ctx.session.hasTemporary(id)) return;
            if (preferredFor(ctx, rows, choices, id)) return;
            const row = findCard(ctx, rows, id);
            if (row?.entry.disable) return;
            const label = m.card ? (row?.entry.comment || name) : name;
            const prevRecipe = snapRecipes.find(r => r.id === id)?.recipe;
            const auto = automaticArchetype(label, row?.entry, lines, index, prevRecipe, worldRules);
            if (!auto && !isArchetypeRecipe(prevRecipe)) return;
            candidates.push({ id, label, auto });
        };

        for (const who of archetypeIntroductions(splitSpeech(last.mes, worldRules), worldRules.voiceArchetypes).keys()) {
            consider(who);
        }
        for (const id of taskIds) {
            const label = ctx.labels.get(id);
            if (label) consider(label);
        }
        if (!candidates.length) return;

        cancelPreseed('', ctx.user);
        const controller = new AbortController();
        const job = { controller, ctx, activeId: '' };
        pendingPreseedByUser.set(ctx.user, job);
        const signal = anySignal([controller.signal, ctx.lifetime.signal]);
        void (async () => {
            try {
                if (preseedDelayMs > 0) {
                    await delay(preseedDelayMs, undefined, { signal, ref: false });
                }
                for (const item of candidates) {
                    const ready = await waitUntilCondition(
                        () => !busy() && !!worker.idleForPreview?.(),
                        { signal, timeoutMs: 15000, sources: [engine?.onIdle, worker.onIdle], fallbackPollMs: 250 },
                    );
                    if (!ready || signal.aborted || ctx.held || !ctx.current() || busy() || !worker.idleForPreview?.()) return;
                    job.activeId = item.id;
                    ctx.labels.set(item.id, item.label);
                    const seeded = await ctx.session.preseed(item.id, item.auto, signal);
                    if (seeded && !signal.aborted && ctx.current()) {
                        ctx.hasVoices = true;
                        ctx.store?.checkpoint();
                    }
                    job.activeId = '';
                }
            } catch { /* aborted or worker busy */ }
            finally {
                if (pendingPreseedByUser.get(ctx.user) === job) pendingPreseedByUser.delete(ctx.user);
            }
        })();
    }

    function stopTone(reason, user = undefined) {
        if (user === '') return;
        const castUsers = user != null ? [String(user)] : [...pendingCastByUser.keys()];
        for (const u of castUsers) {
            const c = pendingCastByUser.get(u);
            if (!c) continue;
            if (reason === generating) {
                c.attempt?.abort(generating);
            } else {
                c.stop.abort();
                pendingCastByUser.delete(u);
            }
        }
        const toneUsers = user != null ? [String(user)] : [...pendingToneByUser.keys()];
        for (const u of toneUsers) {
            const t = pendingToneByUser.get(u);
            if (!t) continue;
            t.abort();
            pendingToneByUser.delete(u);
        }
    }

    async function tryCast(ctx, request, controller, lifetime, warmBase) {
        const until = anySignal([controller.signal, lifetime]);
        const deadlineMs = llmCast ? 9000 : 4500;
        const deadline = setTimeout(() => controller.abort(), deadlineMs);
        try {
            if (warmBase) worker.prepareBase?.(until)?.catch(() => {});
            const result = await raceAbort(
                castImpl(request, until, { ctx, isTry: !!ctx.held, tryId: ctx.tryId || '' }),
                until,
            );
            return until.aborted ? null : result;
        } catch { return null; }
        finally {
            clearTimeout(deadline);
        }
    }

    async function castPassage(ctx, request, signal, warmBase, current) {
        if (ctx.held || !castImpl || signal.aborted || ctx.lifetime.signal.aborted) return null;
        stopTone(undefined, ctx.user);
        const job = { stop: new AbortController(), attempt: null };
        pendingCastByUser.set(ctx.user, job);
        const lifetime = anySignal([job.stop.signal, signal, ctx.lifetime.signal]);
        let end = Date.now() + 25000;
        const castBusy = appleCast ? busy : helperBusy;
        const MAX_GEN_RETRIES = 6;
        let genRetries = 0;
        try {
            for (;;) {
                const waited = !!job.attempt;
                if (castBusy() && onNeedGpu?.()) {
                    end = Math.max(end, Date.now() + 90000);
                }
                const remaining = Math.max(0, end - Date.now());
                if (remaining <= 0) throw new SpeechError('voice_busy');
                if (waited || castBusy()) {
                    const ready = await waitUntilCondition(
                        () => !castBusy(),
                        { signal: lifetime, timeoutMs: remaining, sources: [onIdle], fallbackPollMs: 100 },
                    );
                    if (!ready) throw new SpeechError('voice_busy');
                }
                lifetime.throwIfAborted();
                if (!current()) throw new SpeechError('voice_passage');
                job.attempt = new AbortController();
                const attemptStart = Date.now();
                const result = await tryCast(ctx, request, job.attempt, lifetime, warmBase);
                if (job.attempt.signal.reason !== generating || lifetime.aborted) return result;
                if (++genRetries > MAX_GEN_RETRIES || Date.now() >= end) throw new SpeechError('voice_busy');
                if (Date.now() - attemptStart < 50) {
                    await delay(50, undefined, { signal: lifetime, ref: false }).catch(() => {});
                }
            }
        } finally {
            if (pendingCastByUser.get(ctx.user) === job) pendingCastByUser.delete(ctx.user);
        }
    }

    function predict(ctx, plan, jobs) {
        if (ctx.held || !jobs.length || busy()) return;
        if (!classify && !useAppleModels) return;
        pendingToneByUser.get(ctx.user)?.abort();
        const controller = new AbortController();
        pendingToneByUser.set(ctx.user, controller);
        plan.tone = controller;
        const parts = new Map(jobs.map(j => [j.part, j.urgent ? deliveries : styles]));
        try {
            ctx.classify ??= classify || createToneClassifier(ctx.lifetime.signal, ttsRootDir);
            ctx.classify(jobs, (part, value) => {
                if (!controller.signal.aborted && parts.get(part)?.includes(value)) plan.styles.set(part, value);
            }, controller.signal);
        } catch { controller.abort(); }
    }

    function release(ctx) {
        if (pendingPreseedByUser.get(ctx.user)?.ctx === ctx) cancelPreseed('', ctx.user);
        contexts.delete(ctx.key);
        ahead.clear(ctx);
        ctx.lifetime.abort();
        ctx.replay.invalidate();
        ctx.history.clear();
        ctx.labels.clear();
        ctx.bookCache?.clear();
        for (const plan of ctx.plans.values()) plan.tone?.abort();
        ctx.plans.clear();
        ctx.narrator?.then(buf => buf.fill(0), () => {});
        stage.discardWhere(e => e.ctxKey === ctx.key);
        ctx.store?.close();
        if (ctx.held && !ctx.store && !ctx._closingTry) {
            ctx._closingTry = true;
            closeTryVoices(ctx.held);
        }
        clearTimeout(ctx.previewTimer);
        if (typeof worker.cancelMatching === 'function') {
            worker.cancelMatching({ user: ctx.user, tryId: ctx.tryId || '', ctxKey: ctx.key });
        } else if (ctx.held) {
            worker.pause();
        }
    }

    function moving(dirs, avatar, from, to, files) {
        if (contexts.has(from)) release(contexts.get(from));
        if (!dirs?.root || !fs.existsSync(from) || !fs.existsSync(path.join(dirs.root, 'depart-voices'))) return;
        let meta, old;
        try {
            meta = header(from);
            old = metadataFile(dirs.root, avatar, path.basename(from), meta);
        } catch { return; }
        const next = to && metadataFile(dirs.root, avatar, path.basename(to), meta);
        const suffixes = ['', '.attached'].filter(s => fs.existsSync(old + s));
        for (const suffix of suffixes) files.set(old + suffix, next ? next + suffix : null);
    }

    function expireClips(ctx) {
        ctx.replay.invalidate(meta => meta.temporary && !ctx.session.hasTemporary(meta.temporary));
    }

    function changedVoices(ctx) {
        if (!ctx) return;
        if (pendingPreseedByUser.get(ctx.user)?.ctx === ctx) cancelPreseed('', ctx.user);
        ahead.clear(ctx);
        ctx.history.clear();
        ctx.replay.invalidate();
    }

    function saved(key, lines) {
        const ctx = contexts.get(key);
        if (!ctx) return;
        try {
            const meta = lines[0].chat_metadata;
            if (meta.integrity !== ctx.meta.integrity) { release(ctx); return; }
            ctx.meta = meta;
            ctx.saveSeq = (ctx.saveSeq || 0) + 1;
            const stamps = new Map();
            ctx.replay.invalidate(({ index, stamp }) => {
                if (!stamps.has(index)) {
                    const m = lines[index + 1];
                    stamps.set(index, m && !m.is_system ? passageStamp(m) : null);
                }
                return stamps.get(index) !== stamp;
            });
            const last = lines.at(-1);
            const tag = marker(last);
            const index = lines.length - 2;
            const rows = readRows(ctx);
            const worldRules = cachedWorldRules(ctx);
            let taskIds = [];
            if (tag && !ctx.seen.has(tag) && /^[a-f0-9-]{36}$/i.test(tag)) {
                ctx.seen.add(tag);
                const snapshot = ctx.session.snapshot();
                if (snapshot.recipes.length || ctx.hasVoices || (!ctx.held && worldRules?.voiceArchetypes?.enabled)) {
                    const { defaults, playerName, hasPlayer } = ctx.roster || { defaults: [], playerName: '', hasPlayer: false };
                    const task = passageCast(ctx, lines, index, rows, defaults, recentArchetypeSpeakers(lines, index, worldRules), playerName, hasPlayer, previousConversation, worldRules);
                    taskIds = task.finalize(true).ids;
                    if (snapshot.recipes.length || ctx.hasVoices) {
                        const turn = snapshot.turn + 1;
                        ctx.session.completeTurn(turn, taskIds);
                        ctx.latest = { turn, index, tag };
                        expireClips(ctx);
                        if (snapshot.recipes.length) ctx.store?.checkpoint();
                    }
                }
            }
            if (!ctx.held && worldRules?.voiceArchetypes?.enabled) {
                schedulePreseed(ctx, lines, index, rows, worldRules, taskIds);
            }
        } catch { /* never break a successful chat save */ }
    }

    async function renderWithAnchors(job, signal, tags = {}) {
        const tagged = { ...job, ...tags };
        if (tagged.profile) return anchors.readStorybook(tagged.profile) || worker.render(tagged, signal);
        if (tagged.anchorProfile) {
            const anchor = anchors.readStorybook(tagged.anchorProfile) || anchors.readAccentAnchor(tagged.anchorProfile);
            const { anchorProfile: _ap, anchorTranscript, anchorBlend, ...cleanJob } = tagged;
            if (anchor) {
                try {
                    return await worker.render({
                        ...cleanJob,
                        design_anchor: anchor,
                        design_anchor_text: anchorTranscript,
                        anchor_blend: anchorBlend,
                    }, signal);
                } finally {
                    anchor.fill(0);
                }
            }
            return worker.render(cleanJob, signal);
        }
        return worker.render(tagged, signal);
    }

    function hasStoryIdentity(body) {
        return Boolean(body?.avatar && body?.file && body?.integrity);
    }

    function scope(request) {
        const { avatar, file, tryId = '', integrity, books } = request.body;
        const dirs = request.user?.directories;
        const user = userKey(request);
        if (!user) throw Object.assign(new SpeechError('voice_forbidden'), { status: 403 });
        const { role } = tenantContext(request);
        check(dirs?.root && dirs.chats && dirs.worlds && safe(file) && safe(avatar) && /\.png$/i.test(avatar) && safe(avatar.slice(0, -4)));
        const held = memory.get(user, file, avatar);
        if (request.headers?.['x-depart-try'] === '1' && !held) {
            throw Object.assign(new SpeechError('voice_forbidden'), { status: 403, detail: 'Try session required.' });
        }
        check(held ? held.isolated && tryId && held.id === tryId : !tryId);
        if (held) memory.touch?.(held);
        const key = held || path.join(dirs.chats, avatar.slice(0, -4), sanitize(file + '.jsonl'));
        if (!held) {
            check(
                isSafeRegularFileUnderSync(dirs.chats, path.dirname(key), { expect: 'dir' })
                && isSafeRegularFileUnderSync(dirs.chats, key),
            );
        }
        let ctx = contexts.get(key);
        const fileStamp = held ? '' : storyStamp(key);
        const meta = held ? held.chat?.[0]?.chat_metadata
            : (ctx && fileStamp !== 'missing' && ctx.headerStamp === fileStamp ? ctx.meta : header(key));
        check(meta && meta.integrity === integrity && (held ? meta.depart?.tryId === tryId :
            integrity && !meta.depart?.tryId && !meta.depart?.forkOf?.temporary));
        const read = index => held ? held.chat : speechContext(fs.readFileSync(key, 'utf8'), index);
        if (ctx && ctx.meta.integrity !== meta.integrity) { release(ctx); ctx = null; }
        if (!ctx) {
            const owned = [...contexts.values()].filter(c => c.user === user && !c.held);
            if (!held && owned.length >= 8) release(owned[0]);
            ctx = {
                dirs, key, user, role, avatar, file, tryId, held, meta, read, headerStamp: fileStamp, saveSeq: 0,
                bookCache: new Map(), labels: new Map(), plans: new Map(),
                replay: budget.open(), history: createSceneHistory(), pending: new Map(), lifetime: new AbortController(),
                seen: new Set(read().map(marker).filter(Boolean)),
            };
            const isCurrent = () => {
                if (ctx.lifetime.signal.aborted) return false;
                if (held) return memory.get(user, file, avatar) === held;
                const stamp = storyStamp(key);
                if (stamp === 'missing') return false;
                if (stamp === ctx.headerStamp) return true;
                if (header(key)?.integrity !== integrity) return false;
                ctx.headerStamp = stamp;
                return true;
            };
            const currentCard = (id, cardKey) => {
                const rows = readRows(ctx);
                if (cardKey) {
                    const matching = rows.filter(r => r.key === cardKey);
                    return matching.length === 1 ? matching[0] : null;
                }
                return findCard(ctx, rows, id);
            };
            const resolveSpec = recipe => {
                if (!isArchetypeRecipe(recipe)) return null;
                const rules = cachedWorldRules(ctx);
                return resolveArchetypeSpec(recipe, rules.voiceArchetypes);
            };
            const render = (job, signal) => renderWithAnchors(job, signal, { _user: ctx.user, _tryId: ctx.tryId || '', _ctxKey: ctx.key });
            const scopeInfo = { user: ctx.user, ctxKey: ctx.key, tryId: ctx.tryId || '' };
            const options = { avatar, file, render, currentCard, resolveSpec, anchors, stage, scope: scopeInfo };
            ctx.current = isCurrent;
            ctx.render = render;
            if (held) {
                ctx.session = openTryVoices(memory, { ...options, user, tryId });
                ctx.prune = tryLifecycle(held, () => release(ctx));
            } else {
                ctx.store = openSavedVoices({ ...options, meta, root: dirs.root, isCurrent });
                ctx.session = ctx.store.session;
                ctx.prune = ctx.store.prune;
            }
            contexts.set(key, ctx);
        }
        check(ctx.user === user && ctx.file === file && ctx.avatar === avatar && ctx.tryId === tryId);
        ctx.role = role;
        ctx.books = Array.isArray(books) ? books.filter(safe).slice(0, 40) : [];
        ctx.meta = meta;
        if (!held) ctx.headerStamp = fileStamp;
        return ctx;
    }

    async function prepareAudio(turn, chunks) {
        if (!turn || turn.abort.signal.aborted || !['full', 'dialogue', 'narrator'].includes(turn.mode)) return;
        const owner = [...contexts.values()].find(c => c.user === turn.user && c.avatar === turn.avatar &&
            c.file === turn.chat && c.tryId === turn.tryId);
        if (!owner) return;
        if (!chunks) {
            worker.warmRuntime?.();
            return;
        }
        if (busy() || !owner.current()) return;
        const signal = anySignal([turn.abort.signal, owner.lifetime.signal]);
        if (!turn.id && !worker.idleForPreview?.()) {
            try {
                await waitUntilCondition(
                    () => !!turn.id || busy() || !!worker.idleForPreview?.(),
                    { signal, timeoutMs: 8000, sources: [engine?.onIdle, worker.onIdle], fallbackPollMs: 250 },
                );
            } catch { return; }
            if (turn.id || busy()) return;
        }
        if (signal.aborted || !worker.idleForPreview?.() || !owner.current()) return;
        const text = completedText(chunks);
        if (!text) return;
        const chat = owner.read().slice();
        let mode = turn.mode;
        const last = chat.at(-1);
        if (mode !== 'narrator' && last?.is_user && !last.is_system && matchSayLine(last.mes) !== null) {
            mode = 'dialogue';
        } else {
            chat.push({ mes: text });
        }
        const ctx = { ...owner, read: () => chat, labels: new Map(owner.labels), plans: new Map() };
        const draft = { ctx, owner, turn };
        const { token, count } = await dispatch({ body: { action: 'plan', mode, index: chat.length - 2, expected: chat.at(-1).mes } }, signal, draft);
        if (count && !signal.aborted && !busy() && worker.idleForPreview()) {
            await dispatch({ body: { action: 'speak', token, part: 0 } }, signal, draft);
        }
    }

    async function dispatch(request, signal = new AbortController().signal, draft = null, emit = null) {
        const body = request.body || {};
        const { action } = body;
        const headerTry = request.headers?.['x-depart-try'] === '1';
        const reqUser = draft?.ctx?.user ?? userKey(request);
        const reqUserRoot = draft?.ctx?.dirs?.root ?? request.user?.directories?.root ?? '';

        if (action === 'audition-archetype') {
            if (!reqUser) throw Object.assign(new SpeechError('voice_forbidden'), { status: 403 });
            const live = () => { signal.throwIfAborted(); if (draft?.ctx) check(draft.ctx.current()); };
            const render = draft?.ctx?.render ?? ((job, sig) => renderWithAnchors(job, sig, { _user: reqUser }));
            return handleAuditionArchetype({ body, user: reqUser, render, lifetimeSignal: draft?.ctx?.lifetime?.signal, signal, live, busy, cancelPreseed, anchors });
        }

        // Standalone / no-story actions: My Voices library & standalone player-default target.
        const isStandaloneTarget = body.target?.kind === 'player' && body.target?.scope === 'default';
        if (LIBRARY_ACTIONS.has(action)) {
            const ctx = hasStoryIdentity(body) ? (draft?.ctx ?? scope(request)) : null;
            const rows = ctx ? readRows(ctx) : [];
            const isTry = Boolean(headerTry || body.tryId || ctx?.held);
            return handleLibraryAction({
                action, body, ctx, user: reqUser, userRoot: reqUserRoot, isTry, worker, signal, stage, rows, changedVoices, anchors,
            });
        }
        if (isStandaloneTarget && STANDALONE_DEFAULT_ACTIONS.has(action) && !hasStoryIdentity(body)) {
            if (!reqUser || !reqUserRoot) throw Object.assign(new SpeechError('voice_forbidden'), { status: 403 });
            const isTry = Boolean(headerTry || body.tryId);
            if (action === 'cancel') {
                if (Array.isArray(body.tickets)) for (const t of body.tickets) stage.discard(t, { user: reqUser });
                else if (body.batchId) stage.discardWhere(e => e.user === reqUser && e.batchId === body.batchId);
                else if (body.ticket) stage.discard(body.ticket, { user: reqUser });
                return {};
            }
            const live = () => { signal.throwIfAborted(); };
            if (['preview', 'recreate', 'revoice'].includes(action)) cancelPreseed('', reqUser);
            return handleStudioAction({
                action, body, ctx: null, signal, rows: [], choices: resolveCatalog(), allChoices: resolveCatalog(),
                options: { recipes: [] }, preferred: () => null, live, design: null, changedVoices,
                worldRules: null, anchors, worker, renderWithAnchors, stage, user: reqUser, userRoot: reqUserRoot, isTry,
            });
        }

        if (action === 'settings' && !hasStoryIdentity(body)) {
            if (!reqUser || headerTry || body.tryId) {
                throw Object.assign(new SpeechError('voice_forbidden'), { status: 403, detail: 'Story session required.' });
            }
            const engineInfo = worker.engineInfo ? await worker.engineInfo({ refresh: Boolean(body.refreshVoices), signal }) : {
                kind: worker.directTts ? 'openai-tts' : 'mlx', model: '', defaultVoice: '', supportsBlend: false, voices: [],
            };
            const userPlayerDef = reqUserRoot ? readPlayerDefault(reqUserRoot, { includeAudio: false }) : null;
            const libraryCount = reqUserRoot ? listLibrary(reqUserRoot).length : 0;
            return {
                turns: 10,
                available: worker.available(),
                player: userPlayerDef ? 'My default' : '',
                engine: engineInfo,
                narrator: {
                    activePreset: 'classic-literary',
                    isCustom: false,
                    recipe: null,
                    deliveryTakes: {},
                    worldPackDefault: false,
                    presets: NARRATOR_PRESETS.map(p => ({ id: p.id, label: p.label, summary: p.summary })),
                },
                playerVoice: {
                    mode: 'inherit',
                    hasDefault: Boolean(userPlayerDef),
                    hasStoryOverride: false,
                    hasLegacyPreset: false,
                    source: userPlayerDef ? 'default' : 'none',
                    recipe: userPlayerDef?.recipe || null,
                    defaultRecipe: userPlayerDef?.recipe || null,
                    deliveryTakes: {},
                },
                autoVariety: true,
                libraryCount,
                blendSources: [],
                capabilities: { cast: currentCastKind(), appleModels: useAppleModels },
            };
        }

        const ctx = draft?.ctx ?? scope(request);
        const { session, store } = ctx;
        const isTry = Boolean(headerTry || body.tryId || ctx.held);
        const live = () => { signal.throwIfAborted(); check(ctx.current()); };
        if (action === 'warm') {
            live();
            if (!busy()) worker.warmRuntime?.(ctx.lifetime.signal);
            return {};
        }
        const options = session.snapshot();
        const rows = readRows(ctx);
        const worldRules = cachedWorldRules(ctx);
        const choices = resolveCatalog(worldRules);
        const player = choices.find(p => p.forPlayer);
        if (action === 'listen-player') {
            if (session.getPlayerMode() === 'off') throw new SpeechError('voice_missing');
            const storyP = session.readSpecial('@player');
            if (storyP) {
                if (storyP.audio) return encode({ audio: storyP.audio });
                if (worker?.directTts && worker.available() && storyP.recipe) {
                    const audio = await renderWithAnchors({
                        text: storyP.transcript || 'Hello there.',
                        voiceHint: { ttsVoice: storyP.recipe.ttsVoice || '', speed: storyP.recipe.speed ?? 1.0, seed: storyP.recipe.seed, autoVariety: false },
                    }, anySignal([ctx.lifetime.signal, signal]), { _user: ctx.user, _tryId: ctx.tryId || '', _ctxKey: ctx.key });
                    try { return encode({ audio }); } finally { audio?.fill?.(0); }
                }
                throw new SpeechError('voice_missing');
            }
            const userDef = reqUserRoot ? readPlayerDefault(reqUserRoot, { includeAudio: true }) : null;
            if (userDef) {
                if (userDef.audio) return encode({ audio: userDef.audio });
                if (worker?.directTts && worker.available() && userDef.recipe) {
                    const audio = await renderWithAnchors({
                        text: userDef.transcript || 'Hello there.',
                        voiceHint: { ttsVoice: userDef.recipe.ttsVoice || '', speed: userDef.recipe.speed ?? 1.0, seed: userDef.recipe.seed, autoVariety: false },
                    }, anySignal([ctx.lifetime.signal, signal]), { _user: ctx.user, _tryId: ctx.tryId || '', _ctxKey: ctx.key });
                    try { return encode({ audio }); } finally { audio?.fill?.(0); }
                }
                throw new SpeechError('voice_missing');
            }
            return encode({ audio: check(player).read() });
        }
        if (action === 'settings') {
            let changed = false;
            if (body.turns !== undefined) { session.setSilenceTurns(body.turns); expireClips(ctx); changed = true; }
            if (body.narratorPreset !== undefined) { session.setNarratorPreset(String(body.narratorPreset || '')); changed = true; }
            if (body.playerMode !== undefined) { session.setPlayerMode(String(body.playerMode || 'inherit')); changed = true; }
            if (body.autoVariety !== undefined) { session.setAutoVariety(Boolean(body.autoVariety)); changed = true; }
            if (changed) {
                changedVoices(ctx);
                if (!isTry) store?.checkpoint();
            }
            const engineInfo = worker.engineInfo ? await worker.engineInfo({ refresh: Boolean(body.refreshVoices), signal }) : {
                kind: worker.directTts ? 'openai-tts' : 'mlx', model: '', defaultVoice: '', supportsBlend: false, voices: [],
            };
            const narrInfo = session.info('@narrator');
            const playerInfo = session.info('@player');
            const userPlayerDef = reqUserRoot ? readPlayerDefault(reqUserRoot, { includeAudio: false }) : null;
            const libraryCount = reqUserRoot ? listLibrary(reqUserRoot).length : 0;
            const effectivePlayerMode = session.getPlayerMode();
            const hasPlayerAny = effectivePlayerMode !== 'off' && Boolean(playerInfo.attached || userPlayerDef || player);
            const savedNarrPreset = session.getNarratorPreset();
            const activeNarrPreset = savedNarrPreset || (worldRules?.narrator?.enabled ? (worldRules.narrator.presetKey || '') : 'classic-literary');
            return {
                turns: body.turns ?? session.snapshot().silenceTurns,
                available: worker.available(),
                player: hasPlayerAny ? (playerInfo.attached ? 'Story override' : (userPlayerDef ? 'My default' : player?.id)) : '',
                engine: engineInfo,
                narrator: {
                    activePreset: activeNarrPreset,
                    isCustom: Boolean(narrInfo.attached),
                    recipe: narrInfo.recipe || null,
                    deliveryTakes: narrInfo.deliveryTakes || {},
                    worldPackDefault: Boolean(worldRules?.narrator?.enabled),
                    presets: NARRATOR_PRESETS.map(p => ({ id: p.id, label: p.label, summary: p.summary })),
                },
                playerVoice: {
                    mode: effectivePlayerMode,
                    hasDefault: Boolean(userPlayerDef),
                    hasStoryOverride: Boolean(playerInfo.attached),
                    hasLegacyPreset: Boolean(player),
                    source: effectivePlayerMode === 'off'
                        ? 'off'
                        : (playerInfo.attached ? 'story' : (userPlayerDef ? 'default' : (player ? 'preset' : 'none'))),
                    recipe: playerInfo.recipe || userPlayerDef?.recipe || null,
                    defaultRecipe: userPlayerDef?.recipe || null,
                    deliveryTakes: playerInfo.deliveryTakes || {},
                },
                autoVariety: session.getAutoVariety(),
                libraryCount,
                blendSources: collectBlendSources({
                    ctx, rows, userRoot: reqUserRoot, choices, preferred: id => preferredFor(ctx, rows, choices, id), worker,
                }),
                capabilities: { cast: currentCastKind(), appleModels: useAppleModels },
            };
        }
        if (action === 'cancel') {
            session.cancelPreview(body.ticket, { batchId: body.batchId, tickets: body.tickets });
            if (!isTry && !ctx.held && body.target?.kind === 'player') {
                if (Array.isArray(body.tickets) && body.tickets.length) {
                    for (const tk of body.tickets) stage.discard(tk, { user: ctx.user, ctxKey: '', tryId: '' });
                } else if (body.batchId) {
                    stage.discardWhere(e => e.user === ctx.user && e.ctxKey === '' && e.tryId === '' && e.batchId === body.batchId);
                } else if (body.ticket) {
                    stage.discard(body.ticket, { user: ctx.user, ctxKey: '', tryId: '' });
                }
            }
            return {};
        }
        const preferred = id => preferredFor(ctx, rows, choices, id);
        const ask = async (input, abort = signal) => {
            const targetEngine = resolveHelperEngine();
            if (ctx.held || helperBusy() || (!targetEngine && infer === localInference)) return null;
            try {
                return await infer(targetEngine, ctx, input, anySignal([abort, ctx.lifetime.signal]));
            } catch { return null; }
        };
        const worldDefaultAccent = worldRules?.voiceArchetypes?.defaultAccent || '';
        const design = (entry, directions = '', context = '') => {
            const req = cardDesignRequest(entry, { directions, context, defaultAccent: worldDefaultAccent });
            return async abort => {
                const raw = voiceFields(
                    await ask(req, abort),
                    [directions, entry?.depart_voice, entry?.content, entry?.depart_fixed, entry?.depart_looks, context].filter(Boolean).join(' '),
                    worldDefaultAccent,
                );
                if (!directions && session.getAutoVariety()) {
                    const seedBasis = Number.parseInt(ctx.session.speakerId(entry?.comment || context || 'speaker').slice(0, 8), 16);
                    return applyAutoVarietyTraits(raw, seedBasis, true);
                }
                return raw;
            };
        };

        const playbackDeps = {
            rows,
            choices,
            allChoices: resolveCatalog(),
            player,
            playerDefault: reqUserRoot ? readPlayerDefault(reqUserRoot, { includeAudio: false }) : null,
            readPlayerDefault: reqUserRoot ? (opts) => readPlayerDefault(reqUserRoot, opts) : null,
            options,
            preferred,
            live,
            design,
            busy,
            worker,
            ahead,
            shareCast,
            castPassage,
            predict,
            worldRules,
            cancelPreseed: (keepId = '') => cancelPreseed(keepId, ctx.user),
            anchors,
        };
        if (action === 'plan') {
            return planPassage({ ctx, body, signal, draft, deps: playbackDeps });
        }
        if (action === 'speak') {
            return speakChunk({ ctx, body, signal, draft, emit, deps: playbackDeps });
        }
        if (['preview', 'recreate', 'preset', 'revoice'].includes(action)) cancelPreseed('', ctx.user);
        return handleStudioAction({
            action, body, ctx, signal, rows, choices, allChoices: resolveCatalog(), options, preferred, live, design,
            changedVoices, worldRules, anchors, worker, renderWithAnchors, stage, user: ctx.user, userRoot: reqUserRoot, isTry,
        });
    }

    const VOICE_FRAME = Object.freeze({ PCM: 1, TAIL: 2, META: 3, ERROR: 4 });
    function encodeVoiceFrame(type, payload) {
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        const frame = Buffer.allocUnsafe(5 + data.length);
        frame[0] = type;
        frame.writeUInt32BE(data.length, 1);
        data.copy(frame, 5);
        return frame;
    }

    const ALLOWED_ERROR_CODES = new Set([
        'voice_busy', 'voice_timeout', 'voice_missing', 'worker_audio', 'worker_exit',
        'voice_passage', 'voice_expired', 'voice_stopped', 'voice_upload_invalid',
        'voice_upload_duration', 'voice_upload_silent', 'voice_forbidden', 'voice_rate_limit',
    ]);

    function errorHttpStatus(error, code) {
        if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) return error.status;
        if (code === 'voice_busy' || code === 'voice_rate_limit') return 429;
        if (code === 'voice_forbidden') return 403;
        if (code.startsWith('voice_upload_')) return 400;
        return 409;
    }

    async function handle(req, res) {
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableFinished) controller.abort(); });
        const stream = req.body?.action === 'speak' && req.body.part === 0 && req.body.progressive === 'binary';
        try {
            let sent = 0;
            const emit = stream ? pcm => {
                controller.signal.throwIfAborted();
                if (!sent) {
                    res.set({
                        'Content-Type': 'application/octet-stream',
                        'X-Depart-Voice-Format': 'pcm16-framed-v1',
                        'Cache-Control': 'private, no-store, no-transform',
                        'X-Content-Type-Options': 'nosniff',
                        'X-Accel-Buffering': 'no',
                    });
                }
                sent += pcm.length;
                const frame = encodeVoiceFrame(VOICE_FRAME.PCM, pcm);
                res.write(frame, () => frame.fill(0));
            } : null;
            const data = await dispatch(req, controller.signal, null, emit);
            if (controller.signal.aborted) return;
            if (!sent) return res.json(data);
            const wav = Buffer.from(data.wav, 'base64');
            try {
                if (wav.length < 44 + sent) throw new SpeechError('worker_audio');
                const { prepared, readyAtTap, missingVoice } = data;
                const tailBytes = wav.subarray(44 + sent);
                if (tailBytes.length) {
                    if (tailBytes.length % 2) throw new SpeechError('worker_audio');
                    const tailFrame = encodeVoiceFrame(VOICE_FRAME.TAIL, tailBytes);
                    res.write(tailFrame, () => tailFrame.fill(0));
                }
                const metaFrame = encodeVoiceFrame(
                    VOICE_FRAME.META,
                    Buffer.from(JSON.stringify({ prepared, readyAtTap, missingVoice }), 'utf8'),
                );
                res.end(metaFrame);
            } finally { wav.fill(0); }
        } catch (error) {
            if (controller.signal.aborted) return;
            const code = error instanceof SpeechError && ALLOWED_ERROR_CODES.has(error.code)
                ? error.code : 'voice_unavailable';
            if (res.headersSent) {
                return res.end(encodeVoiceFrame(VOICE_FRAME.ERROR, Buffer.from(JSON.stringify({ error: code }), 'utf8')));
            }
            const status = errorHttpStatus(error, code);
            res.status(status).json({ error: code, ...(error?.detail ? { detail: error.detail } : {}) });
        }
    }

    async function handleUpload(req, res) {
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        const user = userKey(req);
        const userRoot = req.user?.directories?.root || '';
        if (!user || !userRoot) return res.status(403).json({ error: 'voice_forbidden', detail: 'User session required.' });
        if (!uploadLimiter.enter(user)) {
            return res.status(429).json({ error: 'voice_rate_limit', detail: 'Too many voice uploads right now. Please wait a moment.' });
        }
        try {
            const body = req.body || {};
            const ctx = hasStoryIdentity(body) ? scope(req) : null;
            const rows = ctx ? readRows(ctx) : [];
            const isTry = Boolean(req.headers?.['x-depart-try'] === '1' || body.tryId || ctx?.held);
            const data = await handleUploadVoice({ body, ctx, user, userRoot, isTry, stage, rows });
            return res.json(data);
        } catch (error) {
            const code = error instanceof SpeechError && ALLOWED_ERROR_CODES.has(error.code)
                ? error.code : 'voice_upload_invalid';
            const status = errorHttpStatus(error, code);
            return res.status(status).json({ error: code, ...(error?.detail ? { detail: error.detail } : {}) });
        } finally {
            uploadLimiter.leave(user);
        }
    }

    function evictUser(user) {
        const handleStr = String(user || '');
        if (!handleStr) return;
        cancelPreseed('', handleStr);
        stopTone(undefined, handleStr);
        uploadLimiter.evict(handleStr);
        stage.discardWhere(e => e.user === handleStr);
        for (const ctx of [...contexts.values()]) {
            if (ctx.user === handleStr) release(ctx);
        }
        worker.cancelMatching?.({ user: handleStr });
    }

    storyEvents?.on('saved', saved);
    storyEvents?.on('moving', moving);
    return {
        handle,
        handleUpload,
        dispatch: (req, signal) => dispatch(req, signal),
        saved,
        stopTone,
        prepareAudio,
        evictUser,
        beforeGeneration() {
            stopTone(generating);
            if (worker.directTts) return;
            cancelPreseed();
            worker.interruptWarmup?.();
            ahead.interrupt(true);
        },
        pause() { cancelPreseed(); ahead.clear(); stopTone(); worker.pause(); },
        close() {
            cancelPreseed();
            storyEvents?.off('saved', saved);
            storyEvents?.off('moving', moving);
            stopTone();
            uploadLimiter.clear();
            stage.close();
            for (const ctx of [...contexts.values()]) release(ctx);
            worker.close();
        },
    };
}
