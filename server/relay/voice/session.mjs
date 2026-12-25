/**
 * Layer 3: Per-story `StoryVoices` session state, card attachment bridge,
 * saved voice recipe/asset persistence, and ephemeral Try RAM lifecycle.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../../util.mjs';
import { safeMkdirSync } from '../../platform.mjs';
import { storyStamp } from '../../storage-core.mjs';
import { defaultAnchors } from './anchors.mjs';
import { newRecipe, restoreRecipe, synthesisRequest } from './design.mjs';

const DEFAULT_SILENCE_TURNS = 10;
const MAX_REFERENCE = 1024 * 1024; // ~21 seconds of mono PCM16 at 24 kHz
const MAX_RESIDENT = 32;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const token = () => randomBytes(16).toString('hex');

function interval(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000) throw new RangeError('Invalid voice lifetime');
    return value;
}

function dispose(slot) {
    slot.audio?.fill(0);
    slot.controller.abort();
}

function transcriptForRecipe(recipe, resolveSpec, anchors) {
    if (recipe?.version === 3) return resolveSpec?.(recipe)?.auditionText || anchors.transcriptFor();
    return anchors.transcriptFor();
}

function sample(slot, resolveSpec, anchors) {
    if (!slot?.audio) return null;
    return {
        ticket: slot.ticket,
        audio: Buffer.from(slot.audio),
        recipe: slot.recipe,
        transcript: slot.auditionText || transcriptForRecipe(slot.recipe, resolveSpec, anchors),
        ...(slot.preset ? { preset: slot.preset } : {}),
    };
}

function matchesAutoArchetype(automatic, rec) {
    return !!(automatic && rec && automatic.archetype
        && rec.version === 3 && rec.archetype === automatic.archetype && rec.subtype === automatic.subtype);
}

export class StoryVoices {
    #salt;
    #turn;
    #lifetime;
    #recipes = new Map();
    #resident = new Map();
    #speaking = new Set();
    #preview = null;
    #closed = false;
    #render;
    #card;
    #resolveSpec;
    #anchors;

    constructor({ snapshot, render, card, resolveSpec = null, anchors = defaultAnchors }) {
        this.#render = render;
        this.#card = card;
        this.#resolveSpec = resolveSpec;
        this.#anchors = anchors || defaultAnchors;
        this.#salt = snapshot ? snapshot.salt : token();
        this.#turn = snapshot ? snapshot.turn : 0;
        this.#lifetime = interval(snapshot ? snapshot.silenceTurns : DEFAULT_SILENCE_TURNS);
        if (!snapshot) return;
        if (snapshot.version !== 1 || typeof this.#salt !== 'string' || !/^[a-f0-9]{32}$/.test(this.#salt)
            || !Number.isSafeInteger(this.#turn) || this.#turn < 0 || !Array.isArray(snapshot.recipes)) throw new Error('Invalid voice metadata');
        for (const item of snapshot.recipes) {
            this.#check(item?.id);
            this.#recipes.set(item.id, restoreRecipe(item.recipe));
        }
    }

    #check(id) {
        if (this.#closed) throw new Error('Voice session closed');
        if (typeof id !== 'string' || !DIGEST_RE.test(id)) throw new Error('Invalid speaker');
    }

    speakerId(identity) {
        if (this.#closed || typeof identity !== 'string' || !identity.trim()) throw new Error('Missing speaker');
        return createHmac('sha256', this.#salt).update(identity.normalize('NFC').trim().toLowerCase()).digest('hex');
    }

    snapshot() {
        if (this.#closed) throw new Error('Voice session closed');
        return {
            version: 1, salt: this.#salt, turn: this.#turn, silenceTurns: this.#lifetime,
            recipes: Array.from(this.#recipes, ([id, recipe]) => ({ id, recipe })),
        };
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
        if (this.#preview && this.#turn - this.#preview.last >= this.#lifetime) this.cancelPreview();
    }

    #remove(id) {
        const slot = this.#resident.get(id);
        if (slot) {
            this.#resident.delete(id);
            dispose(slot);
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

    async #generate(slot, design, pronunciation, directions = '', { forReference = false } = {}) {
        const { signal } = slot.controller;
        const fields = slot.recipe ? null : await design(signal);
        signal.throwIfAborted();
        const recipe = slot.recipe ?? newRecipe(fields, pronunciation);
        const spec = !directions ? (slot.spec || fields?.spec || (recipe.version === 3 ? this.#resolveSpec?.(recipe) : null)) : null;
        const request = synthesisRequest(recipe, spec, this.#anchors, { directions });
        if (forReference) request.forReference = true;
        const audio = await this.#render(request, signal);
        if (signal.aborted || !Buffer.isBuffer(audio) || !audio.length || audio.length > MAX_REFERENCE) {
            if (Buffer.isBuffer(audio)) audio.fill(0);
            signal.throwIfAborted();
            throw new Error('Invalid voice sample');
        }
        slot.audio = audio;
        slot.recipe = recipe;
        if (request.text) slot.auditionText = request.text;
        if (this.#resident.get(slot.id) === slot) this.#recipes.set(slot.id, recipe);
    }

    async forPlayback(id, design, automatic = null) {
        this.#check(id);
        const saved = this.#card.read(id);
        if (saved) return { ...saved, audio: Buffer.from(saved.audio), attached: true, transcript: transcriptForRecipe(saved.recipe, this.#resolveSpec, this.#anchors) };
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
        const recipe = upgrade ? newRecipe(automatic) : (prior?.version === 3 ? prior : null);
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

    async preview(id, design, pronunciation = '', directions = '', recreate = false) {
        this.#check(id);
        this.cancelPreview();
        const slot = { id, ticket: token(), controller: new AbortController(), last: this.#turn };
        if (recreate) {
            slot.recipe = this.#recipes.get(id);
            if (!slot.recipe) throw new Error('No settings');
        }
        this.#preview = slot;
        try {
            await this.#generate(slot, design, pronunciation, directions);
            slot.controller.signal.throwIfAborted();
            return sample(slot, this.#resolveSpec, this.#anchors);
        } catch (error) {
            if (this.#preview === slot) this.cancelPreview();
            throw error;
        }
    }

    previewPreset(id, preset, recipe) {
        this.#check(id);
        this.cancelPreview();
        this.#preview = {
            id, ticket: token(), controller: new AbortController(), last: this.#turn,
            audio: preset.read(), preset: preset.id, recipe: restoreRecipe({ ...recipe, seed: preset.seed ?? recipe.seed }),
        };
        return sample(this.#preview, this.#resolveSpec, this.#anchors);
    }

    info(id) {
        this.#check(id);
        const saved = this.#card.read(id);
        const slot = this.#resident.get(id);
        return {
            attached: !!saved, remembered: this.#recipes.has(id),
            ...(saved?.preset && { preset: saved.preset }),
            remaining: slot?.audio ? this.#lifetime - (this.#turn - slot.last) : 0,
            pronunciation: (saved?.recipe ?? this.#recipes.get(id))?.pronunciation || '',
        };
    }

    listen(id, ticket) {
        this.#check(id);
        if (ticket) {
            if (this.#preview?.id === id && this.#preview.ticket === ticket) return sample(this.#preview, this.#resolveSpec, this.#anchors);
            if (this.#resident.get(id)?.ticket === ticket) return sample(this.#resident.get(id), this.#resolveSpec, this.#anchors);
            throw new Error('Voice expired');
        }
        const saved = this.#card.read(id);
        if (saved) return { ...saved, audio: Buffer.from(saved.audio), attached: true, transcript: transcriptForRecipe(saved.recipe, this.#resolveSpec, this.#anchors) };
        return this.temporary(id);
    }

    cancelPreview(ticket) {
        if (ticket && this.#preview?.ticket !== ticket) return;
        const slot = this.#preview;
        this.#preview = null;
        if (slot) dispose(slot);
    }

    attach(id, ticket, target, to = id) {
        this.#check(id);
        this.#check(to);
        const slot = this.#preview?.id === id && this.#preview.ticket === ticket ? this.#preview : this.#resident.get(id);
        if (!slot?.audio || slot.ticket !== ticket) throw new Error('Voice no longer available');
        const { audio, recipe, preset } = sample(slot, this.#resolveSpec, this.#anchors);
        if (this.#card.publish(to, target, { audio, recipe, ...(preset ? { preset } : {}) }) !== true) throw new Error('Card changed');
        this.#recipes.set(to, recipe);
        this.#remove(to);
        this.#remove(id);
        if (this.#preview?.id === id) this.cancelPreview();
    }

    detach(id, target) {
        this.#check(id);
        if (!this.#card.publish(id, target, null)) throw new Error('Card changed');
    }

    forgetTemporary(id) {
        this.#check(id);
        this.#recipes.delete(id);
        this.#remove(id);
        if (this.#preview?.id === id) this.cancelPreview();
    }

    close() {
        this.#closed = true;
        this.cancelPreview();
        for (const id of this.#resident.keys()) this.#remove(id);
        this.#recipes.clear();
        this.#speaking.clear();
        this.#card = this.#render = this.#salt = null;
    }
}

/* ================================================================== */
/* Card Attachment Bridge & Disk / Try Storage Adapters               */
/* ================================================================== */
function voiceCardAccess({ current, commit }) {
    return {
        read(id) {
            const row = current(id);
            if (!row?.attached) return null;
            if (row.entry?.disable || row.entry?.depart_type !== 'character'
                || !Buffer.isBuffer(row.attached.audio) || !row.attached.audio.length) throw new Error('Voice unavailable');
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

function attachments(currentCard, data, write) {
    const assets = new Map();
    const validKey = key => typeof key === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(key);
    const approvals = new Map();
    let bytes = 0;
    const limit = 16 * 1024 * 1024;
    for (const item of data) {
        if (!validKey(item.key) || assets.has(item.key) || typeof item.audio !== 'string') throw new Error('Invalid saved voice');
        const audio = Buffer.from(item.audio, 'base64');
        bytes += audio.length;
        if (!audio.length || audio.length > 1024 * 1024 || bytes > limit) throw new Error('Invalid voice size');
        assets.set(item.key, {
            recipe: restoreRecipe(item.recipe), audio,
            ...(/^[a-z0-9-]{1,32}$/i.test(item.preset || '') ? { preset: item.preset } : {}),
        });
    }

    function serialize(entries) {
        return JSON.stringify(Array.from(entries, ([key, { recipe, audio, preset }]) => ({ key, recipe, preset, audio: audio.toString('base64') })));
    }
    const card = voiceCardAccess({
        current(id) {
            const row = currentCard?.(id);
            if (!row || !validKey(row.key)) return null;
            return { ...row, attached: assets.get(row.key) };
        },
        commit(id, row, reference) {
            const old = assets.get(row.key);
            const nextBytes = bytes - (old?.audio.length || 0) + (reference?.audio.length || 0);
            if (nextBytes > limit) throw new Error('Saved voice budget exceeded');
            if (reference) {
                if (write) write(serialize(new Map(assets).set(row.key, reference)));
                assets.set(row.key, reference);
                approvals.set(row.key, id);
            } else {
                if (write) write(serialize([...assets].filter(([key]) => key !== row.key)));
                assets.delete(row.key);
                approvals.delete(row.key);
            }
            bytes = nextBytes;
            old?.audio.fill(0);
            return true;
        },
    });
    return {
        card,
        forKeep() {
            const live = [...assets].filter(([key]) => {
                const row = currentCard?.(approvals.get(key), key);
                return row?.key === key && row.entry?.depart_type === 'character';
            });
            return live.length ? serialize(live) : null;
        },
        prune(keys) {
            const gone = [...assets.keys()].filter(key => keys.has(key));
            if (!gone.length) return;
            if (write) write(serialize([...assets].filter(([key]) => !keys.has(key))));
            for (const key of gone) {
                const { audio } = assets.get(key);
                bytes -= audio.length;
                audio.fill(0);
                assets.delete(key);
                approvals.delete(key);
            }
        },
        clear() {
            for (const asset of assets.values()) asset.audio.fill(0);
            assets.clear();
            approvals.clear();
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

export function openSavedVoices({ root, avatar, file, meta, isCurrent, currentCard, render, resolveSpec = null, anchors = defaultAnchors }) {
    const location = metadataFile(root, avatar, file, meta);
    const references = location + '.attached';
    if (!isCurrent()) throw new Error('Story changed');
    let stamp = storyStamp(location);
    let assetStamp = storyStamp(references);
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
        safeMkdirSync(path.dirname(location), { mode: 0o700 });
        atomicWriteFileSync(references, data, { mode: 0o600 });
        assetStamp = storyStamp(references);
    });
    const session = new StoryVoices({ snapshot, card: assets.card, render, resolveSpec, anchors });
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
            safeMkdirSync(path.dirname(location), { mode: 0o700 });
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

export function openTryVoices(memory, { user, avatar, file, tryId, render, currentCard, resolveSpec = null, anchors = defaultAnchors }) {
    const story = memory.get(user, file, avatar);
    if (!avatar || !tryId || !story?.isolated || story.id !== tryId) throw new Error('Try unavailable');
    if (!privateSessions.has(story)) {
        const assets = attachments(currentCard, [], null);
        const session = new StoryVoices({ render, card: assets.card, resolveSpec, anchors });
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
