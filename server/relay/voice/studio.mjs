/**
 * Layer 5a: Voice Studio CRUD actions (`recent`, `prune`, `info`, `listen`, `preview`,
 * `recreate`, `preset`, `forget`, `attach`, `detach`) and World Rules archetype audition.
 */
import { anySignal } from '../llm-backend.mjs';
import { matchArchetypeVoice, normalizeVoiceArchetypes, resolveArchetypeSpec } from './archetypes.mjs';
import { newRecipe, synthesisRequest, voiceFields } from './design.mjs';
import { splitSpeech } from './script.mjs';
import { silentRefWav, SpeechError } from './presets.mjs';
import { hash, safe, check, lookup, target, findCard, speakers, encode } from './playback.mjs';

const SILENT_REF_WAV = silentRefWav();
const isSilentPlaceholder = (buf) => Buffer.isBuffer(buf) && (buf.length <= 1024 || buf.equals(SILENT_REF_WAV));

export async function handleAuditionArchetype({
    body, ctx = null, user = ctx?.user || '', render = ctx?.render, lifetimeSignal = ctx?.lifetime?.signal,
    signal, live, busy, cancelPreseed, anchors,
}) {
    live();
    cancelPreseed('', user);
    if (busy()) throw new SpeechError('voice_busy');
    const archId = String(body.archetypeId || 'audition').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 48) || 'audition';
    const rawSub = body.subtype && typeof body.subtype === 'object' ? { ...body.subtype, id: body.subtype.id || 'preview' } : null;
    const norm = normalizeVoiceArchetypes({
        enabled: true,
        archetypes: [{ id: archId, nounPattern: 'audition', subtypes: rawSub ? [rawSub] : [] }],
    });
    const sub = norm.archetypes[0]?.subtypes[0];
    check(sub);
    const recipe = newRecipe({
        accent: sub.accent,
        age: sub.age,
        register: sub.register,
        pitch: sub.pitch,
        texture: sub.texture,
        pace: sub.pace,
        tone: sub.tone,
        archetype: archId,
        subtype: sub.id,
        vtlRange: sub.vtlShift,
    });
    const job = synthesisRequest(recipe, sub, anchors);
    const combined = lifetimeSignal ? anySignal([lifetimeSignal, signal]) : signal;
    const audio = await render(job, combined);
    live();
    try {
        return encode({ audio });
    } finally {
        audio?.fill?.(0);
    }
}

export async function handleStudioAction({
    action, body, ctx, signal, rows, choices, options, preferred, live, design, changedVoices,
    worldRules = null, anchors, worker = null,
}) {
    const { session, store } = ctx;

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
        return { recent: recent.reverse().slice(0, 32), cards: rows.filter(r => !r.entry.disable).map(r => ({ ...target(r), name: r.entry.comment })) };
    }
    if (action === 'prune') {
        const pruneBook = (typeof body.book === 'string' && safe(body.book))
            ? body.book
            : (ctx.held?.book || ctx.meta.book);
        const key = hash([pruneBook, body.cardId]).slice(0, 32);
        if (!rows.some(r => r.key === key)) {
            ctx.prune(new Set([key]));
            changedVoices(ctx);
        }
        return {};
    }

    const row = body.card && rows.find(r => r.book === body.card.book && r.entry.uid === body.card.uid);
    const dest = row && session.speakerId(row.entry.comment);
    if (body.card) {
        check(row && !row.entry.disable && findCard(ctx, rows, dest) === row);
        if (body.card.name) check(row.entry.comment === body.card.name);
    }
    const id = body.id ? (ctx.labels.has(body.id) && body.id) : dest;
    check(id);

    function audition(sample) {
        const p = sample.preset && choices.find(c => c.id === sample.preset);
        if (p?.readAudition) {
            sample.audio.fill(0);
            sample.audio = p.readAudition();
        }
        return encode(sample);
    }

    if (action === 'info' || action === 'listen') {
        const info = session.info(id);
        const preset = !info.attached && preferred(id);
        if (action === 'listen') {
            if (!body.ticket && preset) return encode({ audio: (preset.readAudition || preset.read)() });
            const sample = check(session.listen(id, body.ticket));
            if (isSilentPlaceholder(sample.audio) && sample.recipe && ctx.render) {
                const spec = sample.recipe.version === 3
                    ? resolveArchetypeSpec(sample.recipe, worldRules?.voiceArchetypes)
                    : null;
                sample.audio.fill(0);
                sample.audio = await ctx.render(synthesisRequest(sample.recipe, spec, anchors), anySignal([ctx.lifetime.signal, signal]));
            }
            return audition(sample);
        }
        return {
            ...info,
            available: worker ? Boolean(worker.available()) : true,
            ...(preset && { defaultPreset: preset.id }),
            target: row ? target(row) : undefined,
            presets: choices.filter(p => !p.forPlayer).map(p => ({ id: p.id, pronunciation: p.pronunciation })),
        };
    }

    if (action === 'preview' || action === 'recreate' || action === 'preset') {
        if (worker && !worker.available()) throw new SpeechError('voice_missing');
        const recreate = action === 'recreate';
        check(recreate || (dest && id === dest));
        ctx.hasVoices = true;
        ctx.audition = null;
        let sample;
        if (action === 'preset') {
            const p = check(choices.find(pr => !pr.forPlayer && pr.id === body.preset));
            sample = session.previewPreset(id, p, newRecipe(voiceFields({}, 'southern English'), body.pronunciation || p.pronunciation));
        } else {
            const directions = recreate ? '' : String(body.directions || '').trim().slice(0, 1000);
            const autoMatch = !directions && !recreate && worldRules?.voiceArchetypes?.enabled
                ? matchArchetypeVoice(row?.entry.comment, row?.entry, [], null, worldRules.voiceArchetypes)
                : null;
            sample = await session.preview(id, autoMatch ? () => autoMatch : design(row?.entry, directions), body.pronunciation || '', directions, recreate);
        }
        if (signal.aborted || !ctx.current()) {
            session.cancelPreview(sample.ticket);
            live();
        }
        ctx.audition = { ticket: sample.ticket, id, revision: row?.revision, key: row?.key };
        clearTimeout(ctx.previewTimer);
        const ticket = sample.ticket;
        ctx.previewTimer = setTimeout(() => session.cancelPreview(ticket), 300000);
        ctx.previewTimer.unref();
        return { ...audition(sample), target: row ? target(row) : undefined };
    }

    if (action === 'forget') {
        check(!session.info(id).attached);
        session.forgetTemporary(id);
        ctx.labels.delete(id);
        changedVoices(ctx);
        store?.checkpoint();
        return {};
    }

    check(row && body.card.revision === row.revision && body.card.key === row.key);
    if (action === 'attach') {
        if (body.ticket === ctx.audition?.ticket) {
            const a = check(ctx.audition);
            check(a.id === id && (!a.key || (a.key === row.key && a.revision === row.revision)));
        } else {
            const temp = check(session.temporary(id));
            temp.audio.fill(0);
            check(temp.ticket === body.ticket);
        }
        session.attach(id, body.ticket, target(row), dest);
    } else if (action === 'detach' && id === dest) {
        session.detach(id, target(row));
    } else {
        throw new Error('Unknown action');
    }
    changedVoices(ctx);
    store?.checkpoint();
    return {};
}
