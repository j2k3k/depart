/**
 * Layer 3: Per-story `StoryVoices` session state, bounded multi-ticket `StagedPool`,
 * card & special-target (`@narrator`/`@player`) attachment bridge, per-character
 * Delivery Takes persistence, and ephemeral Try RAM lifecycle.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, isSafeRegularFileUnderSync } from '../../util.mjs';
import { safeMkdirSync } from '../../platform.mjs';
import { storyStamp } from '../../storage-core.mjs';
import { isSafeDeliverySlotKey, NARRATOR_PRESETS_BY_ID } from '../../../shared/lib/voice-traits.js';
import { defaultAnchors } from './anchors.mjs';
import { isArchetypeRecipe, newRecipe, restoreRecipe, synthesisRequest } from './design.mjs';
import { MAX_DELIVERY_TAKE_BYTES, MAX_UPLOAD_WAV_BYTES, validateWav } from './presets.mjs';

const DEFAULT_SILENCE_TURNS = 10;
const MAX_REFERENCE = MAX_UPLOAD_WAV_BYTES; // 1 MiB (~21s of mono PCM16 at 24 kHz)
const MAX_RESIDENT = 32;
const MAX_DELIVERY_TAKES_PER_TARGET = 8;
const MAX_TOTAL_ATTACHED_ASSETS = 64;
const SAVED_ATTACHED_BUDGET = 32 * 1024 * 1024;
const TRY_ATTACHED_BUDGET = 16 * 1024 * 1024;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const SPECIAL_KEYS = new Set(['@narrator', '@player']);
const VALID_PLAYER_MODES = new Set(['inherit', 'off', 'custom']);
const token = () => randomBytes(16).toString('hex');

const VALID_ASSET_KEY = (key) => typeof key === 'string' && (
    SPECIAL_KEYS.has(key)
    || /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(key)
);

function interval(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000) throw new RangeError('Invalid voice lifetime');
    return value;
}

function disposeSlot(slot) {
    if (!slot) return;
    slot.audio?.fill(0);
    slot.audio = null;
    slot.controller?.abort();
}

function disposeAsset(asset) {
    if (!asset) return;
    asset.audio?.fill?.(0);
    if (asset.deliveryTakes) {
        for (const take of Object.values(asset.deliveryTakes)) {
            take?.audio?.fill?.(0);
        }
    }
}

function cloneDeliveryTakes(takes) {
    if (!takes) return undefined;
    const out = Object.create(null);
    let count = 0;
    for (const [k, v] of Object.entries(takes)) {
        const normKey = String(k || '').trim().toLowerCase();
        if (!isSafeDeliverySlotKey(normKey) || !v?.audio || Object.hasOwn(out, normKey)) continue;
        out[normKey] = {
            ...v,
            audio: Buffer.from(v.audio),
        };
        count++;
    }
    return count ? out : undefined;
}

function assetByteSize(asset) {
    let n = asset?.audio?.length || 0;
    if (asset?.deliveryTakes) {
        for (const take of Object.values(asset.deliveryTakes)) {
            n += take?.audio?.length || 0;
        }
    }
    return n;
}

function assetWavCount(asset) {
    let n = asset?.audio ? 1 : 0;
    if (asset?.deliveryTakes) {
        for (const take of Object.values(asset.deliveryTakes)) {
            if (take?.audio) n++;
        }
    }
    return n;
}

function transcriptForRecipe(recipe, resolveSpec, anchors) {
    if (recipe?.source === 'upload') return recipe.clipTranscript || '';
    if (recipe?.auditionText) return recipe.auditionText;
    if (isArchetypeRecipe(recipe)) return resolveSpec?.(recipe)?.auditionText || anchors.transcriptFor();
    return anchors.transcriptFor();
}

function cloneSavedSample(saved, resolveSpec, anchors, { attached = false, includeTakes = false } = {}) {
    if (!saved) return null;
    return {
        ...saved,
        audio: saved.audio ? Buffer.from(saved.audio) : null,
        ...(attached ? { attached: true } : {}),
        transcript: transcriptForRecipe(saved.recipe, resolveSpec, anchors),
        ...(includeTakes && saved.deliveryTakes ? { deliveryTakes: cloneDeliveryTakes(saved.deliveryTakes) } : {}),
    };
}

function sample(slot, resolveSpec, anchors) {
    if (!slot?.audio) return null;
    return {
        ticket: slot.ticket,
        audio: Buffer.from(slot.audio),
        recipe: slot.recipe,
        transcript: slot.auditionText !== undefined ? slot.auditionText : transcriptForRecipe(slot.recipe, resolveSpec, anchors),
        ...(slot.preset ? { preset: slot.preset } : {}),
        ...(slot.batchId ? { batchId: slot.batchId } : {}),
        ...(slot.slotKey ? { slotKey: slot.slotKey } : {}),
        ...(slot.phase ? { phase: slot.phase } : {}),
    };
}

function matchesAutoArchetype(automatic, rec) {
    return !!(automatic && rec && automatic.archetype
        && isArchetypeRecipe(rec) && rec.archetype === automatic.archetype && rec.subtype === automatic.subtype);
}

/* ================================================================== */
/* Bounded Multi-Ticket RAM Staging Pool (Zero-Fill on Every Exit)    */
/* ================================================================== */
export class StagedPool {
    #entries = new Map(); // ticket -> entry
    #maxPerContext;
    #maxPerUser;
    #maxStandalonePerUser;
    #maxGlobal;
    #maxBytesPerContext;
    #maxBytesPerUser;
    #maxBytesGlobal;
    #idleTtlMs;
    #reaper = null;

    constructor({
        maxPerContext = 12,
        maxPerUser = 24,
        maxStandalonePerUser = 12,
        maxGlobal = 256,
        maxBytesPerContext = 12 * 1024 * 1024,
        maxBytesPerUser = 24 * 1024 * 1024,
        maxBytesGlobal = 64 * 1024 * 1024,
        idleTtlMs = 5 * 60 * 1000,
        startReaper = false,
    } = {}) {
        this.#maxPerContext = maxPerContext;
        this.#maxPerUser = maxPerUser;
        this.#maxStandalonePerUser = maxStandalonePerUser;
        this.#maxGlobal = maxGlobal;
        this.#maxBytesPerContext = maxBytesPerContext;
        this.#maxBytesPerUser = maxBytesPerUser;
        this.#maxBytesGlobal = maxBytesGlobal;
        this.#idleTtlMs = idleTtlMs;
        if (startReaper) {
            this.#reaper = setInterval(() => this.reap(), 60 * 1000);
            this.#reaper.unref?.();
        }
    }

    #remove(ticket) {
        const entry = this.#entries.get(ticket);
        if (!entry) return false;
        this.#entries.delete(ticket);
        disposeSlot(entry);
        return true;
    }

    #stats(user = '', ctxKey = '') {
        let globalBytes = 0;
        let globalCount = 0;
        let userBytes = 0;
        let userCount = 0;
        let standaloneUserCount = 0;
        let ctxBytes = 0;
        let ctxCount = 0;
        for (const e of this.#entries.values()) {
            const sz = e.audio?.length || 0;
            globalBytes += sz;
            globalCount++;
            if (user && e.user === user) {
                userBytes += sz;
                userCount++;
                if (!e.ctxKey) standaloneUserCount++;
            }
            if (ctxKey && e.ctxKey === ctxKey) {
                ctxBytes += sz;
                ctxCount++;
            }
        }
        return { globalBytes, globalCount, userBytes, userCount, standaloneUserCount, ctxBytes, ctxCount };
    }

    #evictOldest(predicate) {
        for (const [ticket, entry] of this.#entries) {
            if (predicate(entry)) {
                this.#remove(ticket);
                return true;
            }
        }
        return false;
    }

    put(entry) {
        this.reap();
        const now = Date.now();
        const item = {
            ticket: entry.ticket || token(),
            user: String(entry.user || ''),
            ctxKey: entry.ctxKey || '',
            tryId: String(entry.tryId || ''),
            targetKind: String(entry.targetKind || 'card'),
            targetId: String(entry.targetId || ''),
            cardKey: String(entry.cardKey || ''),
            cardRevision: String(entry.cardRevision || ''),
            slotKey: String(entry.slotKey || ''),
            batchId: String(entry.batchId || ''),
            phase: entry.phase === 'design' ? 'design' : 'ready',
            audio: entry.audio || null,
            recipe: entry.recipe || null,
            auditionText: entry.auditionText,
            preset: entry.preset || '',
            controller: entry.controller || new AbortController(),
            last: entry.last ?? 0,
            createdAt: now,
            lastTouched: now,
        };
        const addBytes = item.audio?.length || 0;
        while (item.ctxKey) {
            const s = this.#stats(item.user, item.ctxKey);
            if (s.ctxCount < this.#maxPerContext && s.ctxBytes + addBytes <= this.#maxBytesPerContext) break;
            if (!this.#evictOldest(e => e.ctxKey === item.ctxKey)) break;
        }
        while (!item.ctxKey && item.user) {
            const s = this.#stats(item.user, '');
            if (s.standaloneUserCount < this.#maxStandalonePerUser) break;
            if (!this.#evictOldest(e => e.user === item.user && !e.ctxKey)) break;
        }
        while (item.user) {
            const s = this.#stats(item.user, item.ctxKey);
            if (s.userCount < this.#maxPerUser && s.userBytes + addBytes <= this.#maxBytesPerUser) break;
            if (!this.#evictOldest(e => e.user === item.user)) break;
        }
        for (;;) {
            const s = this.#stats();
            if (s.globalCount < this.#maxGlobal && s.globalBytes + addBytes <= this.#maxBytesGlobal) break;
            if (!this.#evictOldest(() => true)) break;
        }
        this.#entries.set(item.ticket, item);
        return item;
    }

    #matches(entry, filter = {}) {
        if (!entry) return false;
        if (filter.user !== undefined && entry.user !== String(filter.user || '')) return false;
        if (Array.isArray(filter.ctxKeys)) {
            if (!filter.ctxKeys.includes(entry.ctxKey)) return false;
        } else if (filter.ctxKey !== undefined && entry.ctxKey !== filter.ctxKey) {
            return false;
        }
        if (filter.tryId !== undefined && entry.tryId !== String(filter.tryId || '')) return false;
        if (Array.isArray(filter.targetKinds)) {
            if (!filter.targetKinds.includes(entry.targetKind)) return false;
        } else if (filter.targetKind !== undefined && entry.targetKind !== filter.targetKind) {
            return false;
        }
        if (filter.targetId !== undefined && entry.targetId !== filter.targetId) return false;
        if (filter.cardKey !== undefined && entry.cardKey !== String(filter.cardKey || '')) return false;
        if (filter.cardRevision !== undefined && entry.cardRevision !== String(filter.cardRevision || '')) return false;
        if (filter.phase !== undefined && entry.phase !== filter.phase) return false;
        if (filter.slotKey !== undefined && entry.slotKey !== filter.slotKey) return false;
        return true;
    }

    get(ticket, filter = {}) {
        if (typeof ticket !== 'string' || !ticket) return null;
        this.reap();
        const entry = this.#entries.get(ticket);
        if (!entry || !this.#matches(entry, filter)) return null;
        entry.lastTouched = Date.now();
        return entry;
    }

    take(ticket, filter = {}) {
        const entry = this.get(ticket, filter);
        if (!entry) return null;
        this.#entries.delete(ticket);
        return entry;
    }

    discard(ticket, filter = null) {
        if (typeof ticket !== 'string' || !ticket) return false;
        const entry = this.#entries.get(ticket);
        if (!entry) return false;
        if (filter && !this.#matches(entry, filter)) return false;
        return this.#remove(ticket);
    }

    discardWhere(predicate) {
        let count = 0;
        for (const [ticket, entry] of [...this.#entries]) {
            if (predicate(entry)) {
                this.#remove(ticket);
                count++;
            }
        }
        return count;
    }

    reap(now = Date.now()) {
        for (const [ticket, entry] of [...this.#entries]) {
            if (now - entry.lastTouched >= this.#idleTtlMs) {
                this.#remove(ticket);
            }
        }
    }

    size() {
        return this.#entries.size;
    }

    close() {
        clearInterval(this.#reaper);
        this.#reaper = null;
        for (const ticket of [...this.#entries.keys()]) {
            this.#remove(ticket);
        }
    }
}

/* ================================================================== */
/* Per-Story Voice Session (`StoryVoices`)                            */
/* ================================================================== */
export class StoryVoices {
    #salt;
    #turn;
    #lifetime;
    #narratorPreset = '';
    #playerMode = 'inherit';
    #autoVariety = true;
    #recipes = new Map();
    #resident = new Map();
    #inFlightPreviews = new Set();
    #speaking = new Set();
    #stage;
    #ownsStage = false;
    #scope;
    #closed = false;
    #render;
    #card;
    #special;
    #resolveSpec;
    #anchors;

    constructor({ snapshot, render, card, special = null, resolveSpec = null, anchors = defaultAnchors, stage = null, scope = null }) {
        this.#render = render;
        this.#card = card;
        this.#special = special;
        this.#resolveSpec = resolveSpec;
        this.#anchors = anchors || defaultAnchors;
        this.#stage = stage || new StagedPool();
        this.#ownsStage = !stage;
        this.#scope = {
            user: String(scope?.user || ''),
            ctxKey: scope?.ctxKey || '',
            tryId: String(scope?.tryId || ''),
        };
        this.#salt = snapshot ? snapshot.salt : token();
        this.#turn = snapshot ? snapshot.turn : 0;
        this.#lifetime = interval(snapshot ? snapshot.silenceTurns : DEFAULT_SILENCE_TURNS);
        if (!snapshot) return;
        if (snapshot.version !== 1 || typeof this.#salt !== 'string' || !/^[a-f0-9]{32}$/.test(this.#salt)
            || !Number.isSafeInteger(this.#turn) || this.#turn < 0 || !Array.isArray(snapshot.recipes)) throw new Error('Invalid voice metadata');
        if (typeof snapshot.narratorPreset === 'string' && Object.hasOwn(NARRATOR_PRESETS_BY_ID, snapshot.narratorPreset)) {
            this.#narratorPreset = snapshot.narratorPreset;
        }
        if (typeof snapshot.playerMode === 'string' && VALID_PLAYER_MODES.has(snapshot.playerMode)) {
            this.#playerMode = snapshot.playerMode;
        }
        if (typeof snapshot.autoVariety === 'boolean') {
            this.#autoVariety = snapshot.autoVariety;
        }
        for (const item of snapshot.recipes) {
            this.#check(item?.id);
            this.#recipes.set(item.id, restoreRecipe(item.recipe));
        }
    }

    #check(id) {
        if (this.#closed) throw new Error('Voice session closed');
        if (typeof id !== 'string' || !DIGEST_RE.test(id)) throw new Error('Invalid speaker');
    }

    #checkTargetId(id) {
        if (this.#closed) throw new Error('Voice session closed');
        if (SPECIAL_KEYS.has(id)) return;
        this.#check(id);
    }

    speakerId(identity) {
        if (this.#closed || typeof identity !== 'string' || !identity.trim()) throw new Error('Missing speaker');
        return createHmac('sha256', this.#salt).update(identity.normalize('NFC').trim().toLowerCase()).digest('hex');
    }

    snapshot() {
        if (this.#closed) throw new Error('Voice session closed');
        return {
            version: 1,
            salt: this.#salt,
            turn: this.#turn,
            silenceTurns: this.#lifetime,
            ...(this.#narratorPreset ? { narratorPreset: this.#narratorPreset } : {}),
            ...(this.#playerMode !== 'inherit' ? { playerMode: this.#playerMode } : {}),
            ...(!this.#autoVariety ? { autoVariety: false } : {}),
            recipes: Array.from(this.#recipes, ([id, recipe]) => ({ id, recipe })),
        };
    }

    getNarratorPreset() { return this.#narratorPreset; }
    setNarratorPreset(preset = '') {
        if (this.#closed) throw new Error('Voice session closed');
        if (!preset) { this.#narratorPreset = ''; return; }
        if (!Object.hasOwn(NARRATOR_PRESETS_BY_ID, preset)) throw new Error('Invalid narrator preset');
        this.#narratorPreset = preset;
    }

    getPlayerMode() { return this.#playerMode; }
    setPlayerMode(mode = 'inherit') {
        if (this.#closed) throw new Error('Voice session closed');
        if (!VALID_PLAYER_MODES.has(mode)) throw new Error('Invalid player mode');
        this.#playerMode = mode;
    }

    getAutoVariety() { return this.#autoVariety; }
    setAutoVariety(enabled) {
        if (this.#closed) throw new Error('Voice session closed');
        this.#autoVariety = Boolean(enabled);
    }

    completeTurn(ordinal, speakers) {
        if (this.#closed) throw new Error('Voice session closed');
        if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > this.#turn + 1) throw new RangeError('Invalid voice turn');
        if (ordinal <= this.#turn) return false;
        if (!Array.isArray(speakers)) throw new Error('Missing speakers');
        for (const id of speakers) this.#check(id);
        this.#speaking = new Set(speakers);
        this.#turn = ordinal;
        for (const id of this.#speaking) {
            const slot = this.#resident.get(id);
            if (slot) slot.last = ordinal;
        }
        this.#expire();
        return true;
    }

    confirmSpeakers(ordinal, speakers) {
        if (ordinal !== this.#turn || this.#closed) return;
        for (const id of speakers) {
            this.#check(id);
            this.#speaking.add(id);
            const slot = this.#resident.get(id);
            if (slot) slot.last = ordinal;
        }
    }

    setSilenceTurns(turns) {
        this.#lifetime = interval(turns);
        this.#expire();
    }

    #expire() {
        for (const [id, slot] of this.#resident) {
            if (this.#turn - slot.last >= this.#lifetime) this.#remove(id);
        }
        if (this.#scope.ctxKey) {
            this.#stage.discardWhere(e => e.ctxKey === this.#scope.ctxKey && e.user === this.#scope.user && (this.#turn - e.last >= this.#lifetime));
        }
    }

    #remove(id) {
        const slot = this.#resident.get(id);
        if (slot) {
            this.#resident.delete(id);
            disposeSlot(slot);
        }
    }

    hasTemporary(id) {
        return !!this.#resident.get(id)?.audio;
    }

    temporary(id) {
        this.#check(id);
        const slot = this.#resident.get(id);
        return slot?.audio ? { ...sample(slot, this.#resolveSpec, this.#anchors), remaining: this.#lifetime - (this.#turn - slot.last) } : null;
    }

    async #generate(slot, design, pronunciation, directions = '', { forReference = false, requestOverrides = null } = {}) {
        const { signal } = slot.controller;
        const fields = slot.recipe ? null : await design(signal);
        signal.throwIfAborted();
        const recipe = slot.recipe ?? newRecipe(fields, pronunciation);
        const spec = !directions ? (slot.spec || fields?.spec || (isArchetypeRecipe(recipe) ? this.#resolveSpec?.(recipe) : null)) : null;
        const request = {
            ...synthesisRequest(recipe, spec, this.#anchors, { directions }),
            ...(requestOverrides || {}),
        };
        if (forReference) request.forReference = true;
        const audio = await this.#render(request, signal);
        if (signal.aborted || !Buffer.isBuffer(audio) || !audio.length || audio.length > MAX_REFERENCE) {
            if (Buffer.isBuffer(audio)) audio.fill(0);
            signal.throwIfAborted();
            throw new Error('Invalid voice sample');
        }
        slot.audio = audio;
        slot.recipe = recipe;
        if (request.text !== undefined) slot.auditionText = request.text;
        if (this.#resident.get(slot.id) === slot) this.#recipes.set(slot.id, recipe);
    }

    async forPlayback(id, design, automatic = null) {
        this.#check(id);
        const saved = this.#card.read(id);
        if (saved) return cloneSavedSample(saved, this.#resolveSpec, this.#anchors, { attached: true, includeTakes: true });
        const prior = this.#recipes.get(id);
        const upgrade = !!automatic && !matchesAutoArchetype(automatic, prior);
        if (upgrade && !matchesAutoArchetype(automatic, this.#resident.get(id)?.recipe)) this.#remove(id);
        let slot = this.#resident.get(id);
        if (slot) {
            slot.background = false;
        } else {
            if (this.#resident.size >= MAX_RESIDENT) return null;
            slot = {
                id, ticket: token(), controller: new AbortController(), last: this.#turn,
                recipe: upgrade ? newRecipe(automatic) : prior,
                spec: automatic?.spec || null,
            };
            this.#resident.set(id, slot);
            slot.ready = this.#generate(slot, design, '', '', { forReference: true });
        }
        try {
            await slot.ready;
            slot.controller.signal.throwIfAborted();
            return sample(slot, this.#resolveSpec, this.#anchors);
        } catch (error) {
            if (this.#resident.get(id) === slot) this.#remove(id);
            throw error;
        }
    }

    async preseed(id, automatic, signal) {
        this.#check(id);
        if (signal?.aborted || this.#card.read(id) || this.#resident.has(id) || this.#resident.size >= MAX_RESIDENT) return false;
        const prior = this.#recipes.get(id);
        const upgrade = !!automatic && !matchesAutoArchetype(automatic, prior);
        const recipe = upgrade ? newRecipe(automatic) : (isArchetypeRecipe(prior) ? prior : null);
        if (!recipe) return false;
        const slot = {
            id, ticket: token(), controller: new AbortController(), last: this.#turn,
            recipe,
            spec: automatic?.spec || null,
            background: true,
        };
        const onAbort = () => {
            if (slot.background) {
                slot.controller.abort();
                if (this.#resident.get(id) === slot && !slot.audio) this.#remove(id);
            }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.#resident.set(id, slot);
        slot.ready = this.#generate(slot, () => { throw new Error('Preseed requires concrete recipe'); }, '', '', { forReference: true });
        try {
            await slot.ready;
            slot.controller.signal.throwIfAborted();
            slot.background = false;
            return !!slot.audio;
        } catch {
            if (this.#resident.get(id) === slot && !slot.audio) this.#remove(id);
            return false;
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    }

    async preview(id, design, pronunciation = '', directions = '', recreate = false, opts = {}) {
        this.#checkTargetId(id);
        const keepSiblings = Boolean(opts?.keepSiblings);
        const targetKind = opts?.targetKind || (SPECIAL_KEYS.has(id) ? id.slice(1) : 'card');
        if (!keepSiblings) this.cancelPreview();
        const controller = new AbortController();
        const slot = {
            id,
            ticket: token(),
            controller,
            last: this.#turn,
            batchId: String(opts?.batchId || ''),
            slotKey: String(opts?.slotKey || ''),
            phase: opts?.phase === 'design' ? 'design' : 'ready',
        };
        if (opts?.explicitRecipe) {
            slot.recipe = restoreRecipe(opts.explicitRecipe);
        } else if (recreate) {
            slot.recipe = this.#recipes.get(id) || (SPECIAL_KEYS.has(id) ? this.#special?.read(id)?.recipe : this.#card.read(id)?.recipe);
            if (!slot.recipe) throw new Error('No settings');
        }
        this.#inFlightPreviews.add(controller);
        let staged = null;
        try {
            await this.#generate(slot, design, pronunciation, directions, { requestOverrides: opts?.requestOverrides });
            if (this.#closed) throw new Error('Voice session closed');
            slot.controller.signal.throwIfAborted();
            staged = this.#stage.put({
                ...this.#scope,
                ticket: slot.ticket,
                targetKind,
                targetId: id,
                cardKey: String(opts?.cardKey || ''),
                cardRevision: String(opts?.cardRevision || ''),
                slotKey: slot.slotKey,
                batchId: slot.batchId,
                phase: slot.phase,
                audio: slot.audio,
                recipe: slot.recipe,
                auditionText: slot.auditionText,
                controller: slot.controller,
                last: this.#turn,
            });
            slot.audio = null;
            return sample(staged, this.#resolveSpec, this.#anchors);
        } catch (error) {
            if (staged) this.#stage.discard(staged.ticket, this.#scope);
            disposeSlot(slot);
            throw error;
        } finally {
            this.#inFlightPreviews.delete(controller);
        }
    }

    previewPreset(id, preset, recipe, opts = {}) {
        this.#checkTargetId(id);
        if (!opts?.keepSiblings) this.cancelPreview();
        const staged = this.#stage.put({
            ...this.#scope,
            targetKind: opts?.targetKind || (SPECIAL_KEYS.has(id) ? id.slice(1) : 'card'),
            targetId: id,
            cardKey: String(opts?.cardKey || ''),
            cardRevision: String(opts?.cardRevision || ''),
            slotKey: String(opts?.slotKey || ''),
            batchId: String(opts?.batchId || ''),
            phase: 'ready',
            audio: preset.read(),
            preset: preset.id,
            recipe: restoreRecipe({ ...recipe, seed: preset.seed ?? recipe.seed }),
            last: this.#turn,
        });
        return sample(staged, this.#resolveSpec, this.#anchors);
    }

    #readTarget(id) {
        return SPECIAL_KEYS.has(id) ? this.#special?.read(id) : this.#card.read(id);
    }

    #publishTarget(id, target, ref) {
        return SPECIAL_KEYS.has(id) ? this.#special?.publish(id, ref) : this.#card.publish(id, target, ref);
    }

    readSpecial(key, { includeTakes = false } = {}) {
        if (this.#closed || !SPECIAL_KEYS.has(key)) return null;
        return cloneSavedSample(this.#special?.read(key), this.#resolveSpec, this.#anchors, { includeTakes });
    }

    info(id) {
        if (SPECIAL_KEYS.has(id)) {
            const saved = this.#special?.read(id);
            return {
                attached: !!saved,
                remembered: !!saved,
                remaining: 0,
                pronunciation: saved?.recipe?.pronunciation || '',
                ...(saved?.recipe ? { recipe: saved.recipe } : {}),
                deliveryTakes: summarizeTakes(saved?.deliveryTakes),
            };
        }
        this.#check(id);
        const saved = this.#card.read(id);
        const slot = this.#resident.get(id);
        const rec = saved?.recipe ?? this.#recipes.get(id) ?? null;
        return {
            attached: !!saved,
            remembered: this.#recipes.has(id),
            ...(saved?.preset && { preset: saved.preset }),
            remaining: slot?.audio ? this.#lifetime - (this.#turn - slot.last) : 0,
            pronunciation: rec?.pronunciation || '',
            ...(rec ? { recipe: rec } : {}),
            deliveryTakes: summarizeTakes(saved?.deliveryTakes),
        };
    }

    listen(id, ticket, slotKey = '') {
        this.#checkTargetId(id);
        if (ticket) {
            const staged = this.#stage.get(ticket, { ...this.#scope, targetId: id });
            if (staged) return sample(staged, this.#resolveSpec, this.#anchors);
            if (!SPECIAL_KEYS.has(id) && this.#resident.get(id)?.ticket === ticket) {
                return sample(this.#resident.get(id), this.#resolveSpec, this.#anchors);
            }
            throw new Error('Voice expired');
        }
        const saved = this.#readTarget(id);
        if (slotKey) {
            const take = saved?.deliveryTakes?.[slotKey];
            if (!take?.audio) return null;
            return { audio: Buffer.from(take.audio), recipe: saved.recipe, transcript: take.transcript || '', slotKey };
        }
        if (saved) return cloneSavedSample(saved, this.#resolveSpec, this.#anchors, { attached: true });
        return SPECIAL_KEYS.has(id) ? null : this.temporary(id);
    }

    cancelPreview(ticket, { batchId = '', tickets = null } = {}) {
        if (Array.isArray(tickets) && tickets.length) {
            for (const t of tickets) this.#stage.discard(t, this.#scope);
            return;
        }
        if (batchId) {
            this.#stage.discardWhere(e => e.ctxKey === this.#scope.ctxKey && e.user === this.#scope.user && e.batchId === batchId);
            return;
        }
        if (ticket) {
            this.#stage.discard(ticket, this.#scope);
            return;
        }
        for (const ctl of [...this.#inFlightPreviews]) ctl.abort();
        if (this.#scope.ctxKey || this.#ownsStage) {
            this.#stage.discardWhere(e => e.ctxKey === this.#scope.ctxKey && e.user === this.#scope.user);
        }
    }

    attach(id, ticket, target, to = id, {
        discardTickets = null,
        slotKey = '',
        skipBatchDiscard = false,
        targetKind = '',
        targetKinds = null,
        acceptAnyCtx = false,
    } = {}) {
        this.#checkTargetId(id);
        this.#checkTargetId(to);
        const normSlot = slotKey ? String(slotKey).trim().toLowerCase() : '';
        if (normSlot && !isSafeDeliverySlotKey(normSlot)) throw new Error('Invalid delivery slot');

        const ctxFilter = (acceptAnyCtx && !this.#scope.tryId)
            ? { ctxKeys: ['', this.#scope.ctxKey] }
            : { ctxKey: this.#scope.ctxKey };
        const stageFilter = {
            user: this.#scope.user,
            tryId: this.#scope.tryId,
            ...ctxFilter,
            targetId: id,
            slotKey: normSlot,
            phase: 'ready',
            ...(Array.isArray(targetKinds) ? { targetKinds } : (targetKind ? { targetKind } : {})),
        };
        const staged = this.#stage.get(ticket, stageFilter);
        if (staged && staged.targetKind === 'card' && id === to && staged.cardKey) {
            if (!target || staged.cardKey !== target.key || (staged.cardRevision && staged.cardRevision !== target.revision)) {
                throw new Error('Voice no longer available');
            }
        }
        const resident = !staged && !normSlot && !SPECIAL_KEYS.has(id) && this.#resident.get(id)?.ticket === ticket ? this.#resident.get(id) : null;
        const slot = staged || resident;
        if (!slot || (!slot.audio && !slot.recipe?.ttsVoice && slot.recipe?.source !== 'openai')) {
            throw new Error('Voice no longer available');
        }

        const audio = slot.audio ? Buffer.from(slot.audio) : null;
        const recipe = slot.recipe;
        const preset = slot.preset || '';
        const transcript = slot.auditionText !== undefined ? slot.auditionText : transcriptForRecipe(recipe, this.#resolveSpec, this.#anchors);
        let nextRef = null;

        try {
            const existing = this.#readTarget(to);
            if (normSlot) {
                if (!audio || audio.length > MAX_DELIVERY_TAKE_BYTES) throw new Error('Invalid delivery take size');
                if (!existing) throw new Error('Save a base voice before adding delivery takes');
                const nextTakes = cloneDeliveryTakes(existing.deliveryTakes) || Object.create(null);
                if (!Object.hasOwn(nextTakes, normSlot) && Object.keys(nextTakes).length >= MAX_DELIVERY_TAKES_PER_TARGET) {
                    for (const tk of Object.values(nextTakes)) tk?.audio?.fill?.(0);
                    throw new Error('Too many delivery takes on this voice');
                }
                nextTakes[normSlot]?.audio?.fill?.(0);
                nextTakes[normSlot] = {
                    audio,
                    transcript: String(transcript || '').slice(0, 300),
                    seed: recipe.seed,
                    source: recipe.source || 'design',
                    ...(recipe.directions ? { directions: recipe.directions } : {}),
                    ...(recipe.temperature !== undefined ? { temperature: recipe.temperature } : {}),
                };
                nextRef = {
                    recipe: existing.recipe,
                    audio: existing.audio ? Buffer.from(existing.audio) : null,
                    ...(existing.preset ? { preset: existing.preset } : {}),
                    deliveryTakes: nextTakes,
                };
            } else {
                nextRef = {
                    audio,
                    recipe,
                    ...(preset ? { preset } : {}),
                    ...(existing?.deliveryTakes ? { deliveryTakes: cloneDeliveryTakes(existing.deliveryTakes) } : {}),
                };
            }
            if (this.#publishTarget(to, target, nextRef) !== true) {
                throw new Error('Card changed');
            }
            nextRef = null;
            if (!normSlot && !SPECIAL_KEYS.has(to)) {
                this.#recipes.set(to, recipe);
                this.#remove(to);
                this.#remove(id);
            }
        } catch (err) {
            if (nextRef) disposeAsset(nextRef);
            else audio?.fill(0);
            throw err;
        }

        const discardScope = (acceptAnyCtx && !this.#scope.tryId)
            ? { user: this.#scope.user, tryId: '', ctxKeys: ['', this.#scope.ctxKey] }
            : this.#scope;
        if (staged) this.#stage.discard(ticket, discardScope);
        if (Array.isArray(discardTickets)) {
            for (const dt of discardTickets) this.#stage.discard(dt, discardScope);
        }
        if (!skipBatchDiscard && staged?.batchId) {
            this.#stage.discardWhere(e => e.user === this.#scope.user && e.batchId === staged.batchId
                && ((acceptAnyCtx && !this.#scope.tryId) ? (e.ctxKey === '' || e.ctxKey === this.#scope.ctxKey) : e.ctxKey === this.#scope.ctxKey));
        }
    }

    detachDeliveryTake(id, target, slotKey) {
        this.#checkTargetId(id);
        const normSlot = String(slotKey || '').trim().toLowerCase();
        if (!isSafeDeliverySlotKey(normSlot)) throw new Error('Invalid delivery slot');
        const existing = this.#readTarget(id);
        if (!existing?.deliveryTakes?.[normSlot]) return;
        const nextTakes = cloneDeliveryTakes(existing.deliveryTakes) || Object.create(null);
        nextTakes[normSlot]?.audio?.fill?.(0);
        delete nextTakes[normSlot];
        const nextRef = {
            recipe: existing.recipe,
            audio: existing.audio ? Buffer.from(existing.audio) : null,
            ...(existing.preset ? { preset: existing.preset } : {}),
            ...(Object.keys(nextTakes).length ? { deliveryTakes: nextTakes } : {}),
        };
        try {
            if (this.#publishTarget(id, target, nextRef) !== true) {
                throw new Error('Card changed');
            }
        } catch (err) {
            disposeAsset(nextRef);
            throw err;
        }
    }

    detach(id, target) {
        this.#checkTargetId(id);
        if (!this.#publishTarget(id, target, null)) throw new Error('Card changed');
    }

    forgetTemporary(id) {
        this.#check(id);
        this.#recipes.delete(id);
        this.#remove(id);
        this.#stage.discardWhere(e => e.ctxKey === this.#scope.ctxKey && e.user === this.#scope.user && e.targetId === id);
    }

    close() {
        this.#closed = true;
        for (const ctl of [...this.#inFlightPreviews]) ctl.abort();
        this.#inFlightPreviews.clear();
        if (this.#ownsStage) this.#stage.close();
        else if (this.#scope.ctxKey) this.#stage.discardWhere(e => e.ctxKey === this.#scope.ctxKey && e.user === this.#scope.user);
        for (const id of this.#resident.keys()) this.#remove(id);
        this.#recipes.clear();
        this.#speaking.clear();
        this.#card = this.#special = this.#render = this.#salt = null;
    }
}

function summarizeTakes(takes) {
    const out = {};
    if (!takes) return out;
    for (const [k, v] of Object.entries(takes)) {
        if (!isSafeDeliverySlotKey(k) || !v?.audio) continue;
        out[k] = {
            exists: true,
            source: v.source || 'design',
            ...(v.directions ? { directions: v.directions } : {}),
            ...(v.transcript ? { transcript: v.transcript } : {}),
        };
    }
    return out;
}

/* ================================================================== */
/* Card & Special-Target Attachment Bridge + Disk / Try Adapters      */
/* ================================================================== */
function voiceCardAccess({ current, commit }) {
    return {
        read(id) {
            const row = current(id);
            if (!row?.attached) return null;
            const hasAudio = Buffer.isBuffer(row.attached.audio) && row.attached.audio.length > 0;
            const isOpenAi = row.attached.recipe?.source === 'openai' || Boolean(row.attached.recipe?.ttsVoice);
            if (row.entry?.disable || row.entry?.depart_type !== 'character' || (!hasAudio && !isOpenAi)) {
                throw new Error('Voice unavailable');
            }
            return row.attached;
        },
        publish(id, target, reference) {
            const row = current(id);
            if (!row || !target || !row.key || row.key !== target.key || !row.book || row.book !== target.book || row.entry?.uid == null || row.entry.uid !== target.uid
                || !row.revision || row.revision !== target.revision || row.entry.disable || row.entry.depart_type !== 'character') return false;
            return commit(id, row, reference);
        },
    };
}

function decodeBase64WavChecked(b64, maxBytes) {
    if (typeof b64 !== 'string' || !b64.length || b64.length > Math.ceil(maxBytes / 3) * 4 + 8) {
        throw new Error('Invalid voice size');
    }
    const buf = Buffer.from(b64, 'base64');
    try {
        return validateWav(buf, maxBytes);
    } catch {
        buf.fill(0);
        throw new Error('Invalid saved voice');
    }
}

function attachments(currentCard, data, write, { budgetLimit = SAVED_ATTACHED_BUDGET } = {}) {
    const assets = new Map();
    const approvals = new Map();
    let bytes = 0;
    let totalWavs = 0;

    try {
        for (const item of data) {
            if (!item || typeof item !== 'object' || !VALID_ASSET_KEY(item.key) || assets.has(item.key)) {
                throw new Error('Invalid saved voice');
            }
            const recipe = restoreRecipe(item.recipe);
            let audio = null;
            if (typeof item.audio === 'string' && item.audio.length) {
                audio = decodeBase64WavChecked(item.audio, MAX_REFERENCE);
            } else if (recipe.source !== 'openai' && !recipe.ttsVoice) {
                throw new Error('Invalid saved voice');
            }
            let deliveryTakes;
            if (item.deliveryTakes && typeof item.deliveryTakes === 'object' && !Array.isArray(item.deliveryTakes)) {
                deliveryTakes = Object.create(null);
                let count = 0;
                for (const [rawSlotKey, rawTake] of Object.entries(item.deliveryTakes)) {
                    const slotKey = String(rawSlotKey || '').trim().toLowerCase();
                    if (!isSafeDeliverySlotKey(slotKey) || !rawTake || typeof rawTake !== 'object' || Object.hasOwn(deliveryTakes, slotKey)) continue;
                    if (++count > MAX_DELIVERY_TAKES_PER_TARGET) {
                        for (const tk of Object.values(deliveryTakes)) tk?.audio?.fill?.(0);
                        audio?.fill?.(0);
                        throw new Error('Invalid saved voice');
                    }
                    let takeAudio;
                    try {
                        takeAudio = decodeBase64WavChecked(rawTake.audio, MAX_DELIVERY_TAKE_BYTES);
                    } catch (err) {
                        for (const tk of Object.values(deliveryTakes)) tk?.audio?.fill?.(0);
                        audio?.fill?.(0);
                        throw err;
                    }
                    deliveryTakes[slotKey] = {
                        audio: takeAudio,
                        transcript: typeof rawTake.transcript === 'string' ? rawTake.transcript.slice(0, 300) : '',
                        seed: Number.isInteger(rawTake.seed) ? rawTake.seed : recipe.seed,
                        source: typeof rawTake.source === 'string' ? rawTake.source.slice(0, 16) : 'design',
                        ...(typeof rawTake.directions === 'string' && rawTake.directions ? { directions: rawTake.directions.slice(0, 1000) } : {}),
                        ...(Number.isFinite(Number(rawTake.temperature)) ? { temperature: Number(rawTake.temperature) } : {}),
                    };
                }
                if (!count) deliveryTakes = undefined;
            }
            const entry = {
                recipe,
                audio,
                ...(/^[a-z0-9-]{1,32}$/i.test(item.preset || '') ? { preset: item.preset } : {}),
                ...(deliveryTakes ? { deliveryTakes } : {}),
            };
            bytes += assetByteSize(entry);
            totalWavs += assetWavCount(entry);
            if (bytes > budgetLimit || totalWavs > MAX_TOTAL_ATTACHED_ASSETS) {
                disposeAsset(entry);
                throw new Error('Invalid voice size');
            }
            assets.set(item.key, entry);
        }
    } catch (err) {
        for (const asset of assets.values()) disposeAsset(asset);
        assets.clear();
        throw err;
    }

    function serialize(entries) {
        return JSON.stringify(Array.from(entries, ([key, { recipe, audio, preset, deliveryTakes }]) => ({
            key,
            recipe,
            ...(preset ? { preset } : {}),
            audio: audio ? audio.toString('base64') : '',
            ...(deliveryTakes && Object.keys(deliveryTakes).length ? {
                deliveryTakes: Object.fromEntries(
                    Object.entries(deliveryTakes).map(([sk, tv]) => [sk, {
                        audio: tv.audio.toString('base64'),
                        transcript: tv.transcript || '',
                        seed: tv.seed,
                        source: tv.source || 'design',
                        ...(tv.directions ? { directions: tv.directions } : {}),
                        ...(tv.temperature !== undefined ? { temperature: tv.temperature } : {}),
                    }]),
                ),
            } : {}),
        })));
    }

    function commitKey(key, id, reference) {
        const old = assets.get(key);
        const nextBytes = bytes - assetByteSize(old) + assetByteSize(reference);
        const nextWavs = totalWavs - assetWavCount(old) + assetWavCount(reference);
        if (nextBytes > budgetLimit || nextWavs > MAX_TOTAL_ATTACHED_ASSETS) {
            throw new Error('Saved voice budget exceeded');
        }
        if (reference) {
            if (write) write(serialize(new Map(assets).set(key, reference)));
            assets.set(key, reference);
            if (id) approvals.set(key, id);
        } else {
            if (write) write(serialize([...assets].filter(([k]) => k !== key)));
            assets.delete(key);
            approvals.delete(key);
        }
        bytes = nextBytes;
        totalWavs = nextWavs;
        disposeAsset(old);
        return true;
    }

    const card = voiceCardAccess({
        current(id) {
            const row = currentCard?.(id);
            if (!row || !VALID_ASSET_KEY(row.key) || SPECIAL_KEYS.has(row.key)) return null;
            return { ...row, attached: assets.get(row.key) };
        },
        commit(id, row, reference) {
            return commitKey(row.key, id, reference);
        },
    });

    const special = {
        read(key) {
            if (!SPECIAL_KEYS.has(key)) return null;
            return assets.get(key) || null;
        },
        publish(key, reference) {
            if (!SPECIAL_KEYS.has(key)) return false;
            return commitKey(key, null, reference);
        },
    };

    return {
        card,
        special,
        forKeep() {
            const live = [...assets].filter(([key]) => {
                if (SPECIAL_KEYS.has(key)) return true;
                const row = currentCard?.(approvals.get(key), key);
                return row?.key === key && row.entry?.depart_type === 'character';
            });
            return live.length ? serialize(live) : null;
        },
        prune(keys) {
            const gone = [...assets.keys()].filter(key => !SPECIAL_KEYS.has(key) && keys.has(key));
            if (!gone.length) return;
            if (write) write(serialize([...assets].filter(([key]) => !gone.includes(key))));
            for (const key of gone) {
                const old = assets.get(key);
                bytes -= assetByteSize(old);
                totalWavs -= assetWavCount(old);
                disposeAsset(old);
                assets.delete(key);
                approvals.delete(key);
            }
        },
        clear() {
            for (const asset of assets.values()) disposeAsset(asset);
            assets.clear();
            approvals.clear();
            bytes = 0;
            totalWavs = 0;
        },
    };
}

export function metadataFile(root, avatar, file, meta) {
    const name = String(file || '').replace(/\.jsonl$/, '');
    const dep = meta?.depart;
    if (typeof root !== 'string' || !root.trim() || !avatar || !name || typeof meta?.integrity !== 'string' || !meta.integrity
        || dep?.tryId || dep?.forkOf?.temporary || (/^Depart Try [a-f0-9-]{36}$/i.test(name) && !dep?.forkOf?.keptAt)) {
        throw new Error('A saved story is required');
    }
    const key = createHash('sha256').update(JSON.stringify([avatar, name, meta.integrity])).digest('hex');
    return path.resolve(root, 'depart-voices', key + '.json');
}

export function openSavedVoices({ root, avatar, file, meta, isCurrent, currentCard, render, resolveSpec = null, anchors = defaultAnchors, stage = null, scope = null }) {
    const location = metadataFile(root, avatar, file, meta);
    const voicesDir = path.dirname(location);
    const references = location + '.attached';
    if (!isCurrent()) throw new Error('Story changed');
    if (fs.existsSync(voicesDir) && !isSafeRegularFileUnderSync(root, voicesDir, { expect: 'dir' })) {
        throw new Error('Invalid voice directory');
    }
    let stamp = storyStamp(location);
    let assetStamp = storyStamp(references);
    if (stamp !== 'missing' && !isSafeRegularFileUnderSync(voicesDir, location)) throw new Error('Invalid voice file');
    if (assetStamp !== 'missing' && !isSafeRegularFileUnderSync(voicesDir, references)) throw new Error('Invalid voice file');
    const snapshot = stamp === 'missing' ? undefined : JSON.parse(fs.readFileSync(location, 'utf8'));
    let closed = false;
    const check = () => {
        if (closed || !isCurrent() || metadataFile(root, avatar, file, meta) !== location || storyStamp(location) !== stamp
            || storyStamp(references) !== assetStamp) {
            throw new Error('Story changed');
        }
    };
    const assets = attachments((id, key) => {
        check();
        return currentCard?.(id, key);
    }, assetStamp === 'missing' ? [] : JSON.parse(fs.readFileSync(references, 'utf8')), data => {
        check();
        safeMkdirSync(voicesDir, { mode: 0o700 });
        atomicWriteFileSync(references, data, { mode: 0o600 });
        assetStamp = storyStamp(references);
    }, { budgetLimit: SAVED_ATTACHED_BUDGET });
    const session = new StoryVoices({ snapshot, card: assets.card, special: assets.special, render, resolveSpec, anchors, stage, scope });
    return {
        session,
        prune: assets.prune,
        close() {
            session.close();
            assets.clear();
            closed = true;
        },
        checkpoint() {
            check();
            const data = JSON.stringify(session.snapshot());
            safeMkdirSync(voicesDir, { mode: 0o700 });
            atomicWriteFileSync(location, data, { mode: 0o600 });
            stamp = storyStamp(location);
        },
        remove() {
            check();
            if (assetStamp !== 'missing') fs.unlinkSync(references);
            if (stamp !== 'missing') fs.unlinkSync(location);
            session.close();
            assets.clear();
            closed = true;
        },
    };
}

const privateSessions = new WeakMap();

export function openTryVoices(memory, { user, avatar, file, tryId, render, currentCard, resolveSpec = null, anchors = defaultAnchors, stage = null, scope = null }) {
    const story = memory.get(user, file, avatar);
    if (!avatar || !tryId || !story?.isolated || story.id !== tryId) throw new Error('Try unavailable');
    if (!privateSessions.has(story)) {
        const assets = attachments(currentCard, [], null, { budgetLimit: TRY_ATTACHED_BUDGET });
        const session = new StoryVoices({ render, card: assets.card, special: assets.special, resolveSpec, anchors, stage, scope });
        privateSessions.set(story, { session, assets });
    }
    return privateSessions.get(story).session;
}

export function closeTryVoices(story) {
    const held = privateSessions.get(story);
    held?.onClose?.();
    held?.session.close();
    held?.assets.clear();
    privateSessions.delete(story);
}

export function tryLifecycle(story, onClose) {
    const held = privateSessions.get(story);
    held.onClose = onClose;
    return held.assets.prune;
}

export function keptVoiceFiles(story, root, promotedMeta) {
    const voices = privateSessions.get(story);
    if (!voices) return [];
    const location = metadataFile(root, story.avatar, story.file, promotedMeta);
    const files = [[location, JSON.stringify(voices.session.snapshot())]];
    const attached = voices.assets.forKeep();
    if (attached) files.push([location + '.attached', attached]);
    return files;
}
