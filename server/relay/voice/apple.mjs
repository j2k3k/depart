/**
 * Layer 2: Optional Apple on-device FoundationModels helpers (`voice-cast`, `voice-tone`),
 * tone/continuity projection, and single-model cast sharing queue.
 *
 * Apple FoundationModels helpers are opt-in (`tts.appleModels: true`, off by default)
 * and macOS 26+ only; Depart uses cross-platform local Story AI casting by default.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { escapeRegex, matchSayLine } from '../../../shared/lib/text.js';
import { PLAYER, splitSpeech, styles, withReactions, sceneBreak as resetScene } from './script.mjs';
import { ttsRoot as DEFAULT_TTS_ROOT } from './presets.mjs';
import { anySignal, raceAbort } from '../llm-backend.mjs';

/* ================================================================== */
/* Apple On-Device Speaker Casting (`voice-cast`)                     */
/* ================================================================== */
export function hasAppleVoiceModels(root = DEFAULT_TTS_ROOT, {
    platform = process.platform,
    exists = fs.existsSync,
} = {}) {
    if (platform !== 'darwin') return { cast: false, tone: false };
    const dir = root || DEFAULT_TTS_ROOT;
    return {
        cast: Boolean(exists(path.join(dir, 'voice-cast'))),
        tone: Boolean(exists(path.join(dir, 'voice-tone'))),
    };
}

export function castBackend(root = DEFAULT_TTS_ROOT, {
    appleModels = false,
    platform = process.platform,
    exists = fs.existsSync,
} = {}) {
    if (!appleModels || platform !== 'darwin') return 'lexical';
    return exists(path.join(root || DEFAULT_TTS_ROOT, 'voice-cast')) ? 'apple' : 'lexical';
}

export function castOnDevice(request, signal, root = DEFAULT_TTS_ROOT) {
    if (signal.aborted || process.platform !== 'darwin') return null;
    const binary = path.join(root || DEFAULT_TTS_ROOT, 'voice-cast');
    if (!fs.existsSync(binary)) return null;
    const input = Buffer.from(JSON.stringify(request) + '\n');
    if (input.length > 24001) { input.fill(0); return null; }
    return new Promise(resolve => {
        const proc = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'], env: { LANG: 'en_US.UTF-8' } });
        let output = '', finished = false;
        function finish(result) {
            if (finished) return;
            finished = true;
            signal.removeEventListener('abort', stop);
            if (proc.pid && proc.exitCode === null) proc.kill('SIGKILL');
            input.fill(0);
            output = '';
            resolve(result);
        }
        function stop() { finish(null); }
        signal.addEventListener('abort', stop, { once: true });
        proc.on('error', stop);
        proc.stdin.on('error', stop);
        proc.stdout.setEncoding('utf8').on('error', stop).on('data', chunk => {
            if (finished) return;
            output += chunk;
            if (output.length > 4096) stop();
        });
        proc.once('close', code => {
            if (finished || code !== 0 || signal.aborted) return stop();
            try { finish(JSON.parse(output)); } catch { stop(); }
        });
        proc.stdin.end(input, () => input.fill(0));
    });
}

/* ================================================================== */
/* Delivery Continuity & Apple On-Device Tone Classifier (`voice-tone`)*/
/* ================================================================== */
const injury = /\b(?:ach\w*|agony|blood\w*|bleed\w*|bruise\w*|burn\w*|broken|cramp\w*|flinch\w*|grimac\w*|hurt\w*|injur\w*|limp\w*|pain\w*|sore|sprain\w*|sting\w*|throb\w*|winc\w*|wound\w*)\b/i;
const tears = /\b(?:sob(?:bed|bing|s)?|weeps?|weeping|wept|crying|tears|tearful|chokes? up)\b/i;
const recovered = /\b(?:calm(?:s|ed|ly)?|compos(?:ed|ure)|steady|steadie[sd]|regains?|relaxe[sd]|recover(?:s|ed)?|dries|dried|wipes? (?:his|her|their|your|away the) tears|laugh(?:s|ed)?|chuckl(?:es|ed)|pain (?:fades|eases)|stops? (?:crying|sobbing)|catches? (?:his|her|their|your) breath)\b/i;
const softens = new Map([['sob', 'cry'], ['cry', 'cry'], ['pain', 'pain'], ['gasp', 'gasp'], ['whisper', 'whisper']]);

function resolvePresetRoles(voiceTone) {
    return voiceTone?.presetRoles && typeof voiceTone.presetRoles === 'object' ? voiceTone.presetRoles : {};
}

function canCry({ speaker, context, words }, knownRoleNames = []) {
    if (/\b(?:I|my)\b.{0,40}\b(?:miss|lost|tears|cry|stop crying|fault)\b/i.test(words)) return true;
    const scene = context.split(/[.!?\n]/).reverse().find(s => tears.test(s));
    if (!scene) return true;
    if (/\b(?:comfort\w*|reassur\w*|consol\w*)\b/i.test(scene)) return false;
    const first = scene.trim().split(/[^\p{L}]/u)[0];
    if (first.toLowerCase() === speaker.toLowerCase()) return true;
    if (/\b(?:comfort\w*|reassur\w*|calm\w*|consol\w*)\b/i.test(context.slice(-180))) return false;
    const knownSet = new Set(['You', 'Other', 'Someone', 'A', 'An', 'The', ...knownRoleNames.filter(Boolean)]);
    return !knownSet.has(first);
}

export function previousConversation(chat, index, prior, limit = 3, worldRules = null) {
    const lines = [];
    for (let i = Math.max(1, index + 1 - limit); i <= index; i++) {
        const m = chat[i];
        if (m?.is_system || !m?.mes) continue;
        if (m.is_user) {
            const sayText = matchSayLine(m.mes);
            if (sayText) lines.push('You: ' + sayText);
        } else {
            let q = 0;
            for (const span of splitSpeech(m.mes, worldRules)) {
                if (!span.dialogue && resetScene.test(span.text)) lines.length = 0;
                const resolved = span.dialogue && prior?.get(i - 1)?.[q++]?.name;
                const who = resolved || (span.speaker === PLAYER ? 'You' : span.speaker);
                lines.push(who ? who + ': ' + span.text : span.text);
            }
        }
    }
    return lines.join('\n').slice(-900);
}

function roleName(span, expressive, presetRoles = {}) {
    if (span.speaker === PLAYER) return 'You';
    const preset = expressive.get(span.speaker);
    return (preset && preset !== '@auto' && Object.hasOwn(presetRoles, preset) && presetRoles[preset]) || '';
}

function carryKey(span, expressive, presetRoles = {}) {
    return roleName(span, expressive, presetRoles) || (expressive.has(span.speaker) ? span.speaker : '');
}

export function continuingDelivery(chat, index, spans, expressive, history, voiceTone = null, worldRules = null) {
    const recent = new Map();
    const presetRoles = resolvePresetRoles(voiceTone);
    const subjectNames = [...new Set([...Object.values(presetRoles).filter(Boolean), 'You', 'you'])];
    const subjectRe = new RegExp(`^\\s*(${subjectNames.map(escapeRegex).join('|')})\\b`);
    let prior = chat[index];
    if (prior?.is_user && !prior.is_system && matchSayLine(prior.mes) !== null) prior = chat[index - 1];
    if (!prior?.mes || prior.is_user || prior.is_system || !expressive.size) return;
    const boundary = text => resetScene.test(text) || recovered.test(text);
    function updateScene(text) {
        if (resetScene.test(text)) return recent.clear();
        for (const clause of text.split(/[.!?;\n]+/u)) {
            if (!recovered.test(clause)) continue;
            const subject = subjectRe.exec(clause)?.[1];
            if (!subject) return recent.clear();
            recent.delete(subject === 'you' ? 'You' : subject);
        }
    }
    const identified = history?.get(prior === chat[index] ? index - 1 : index - 2);
    let q = 0;
    for (const s of withReactions(splitSpeech(prior.mes, worldRules))) {
        if (!s.dialogue && !s.reaction) {
            updateScene(s.text);
            continue;
        }
        const speaker = s.dialogue && identified?.[q++];
        const who = speaker ? carryKey({ speaker: speaker.id }, expressive, presetRoles) : s.speaker === PLAYER ? 'You' : s.speaker;
        if (softens.has(s.style)) recent.set(who, softens.get(s.style));
        else recent.delete(who);
    }
    if (!recent.size) return;
    const carried = new Map();
    for (const [i, s] of spans.entries()) {
        if (!s.dialogue && !s.reaction) {
            updateScene(s.text);
            continue;
        }
        const who = carryKey(s, expressive, presetRoles);
        const style = recent.get(who);
        recent.delete(who);
        if (!style || s.style || s.neutral || s.urgent || !s.dialogue || s.reaction || boundary(s.text)
            || /\b(?:i['’]?m|i am|we['’]?re|we are) (?:fine|better|okay|all right)|\b(?:safe now|doesn['’]t hurt|all better)\b/i.test(s.text)) continue;
        carried.set(i, style);
    }
    return carried.size ? carried : undefined;
}

function sanitizeExtraTones(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const tone = item.trim().toLowerCase();
        if (tone && styles.includes(tone) && !out.includes(tone)) out.push(tone);
    }
    return out;
}

export function toneJobs(chat, index, spans, chunks, sources, expressive, history, voiceTone = null, worldRules = null) {
    const jobs = [];
    const presetRoles = resolvePresetRoles(voiceTone);
    const directors = voiceTone?.directors && typeof voiceTone.directors === 'object' ? voiceTone.directors : {};
    const roleNames = Object.values(presetRoles).filter(Boolean);
    let context = previousConversation(chat, index, history, 3, worldRules);
    let part = 0;
    for (const span of spans) {
        if (span.reaction) {
            if (sources[part] === span) part++;
            continue;
        }
        const preset = expressive.get(span.speaker);
        const speaker = roleName(span, expressive, presetRoles);
        const director = speaker && Object.hasOwn(directors, speaker) && directors[speaker] && typeof directors[speaker] === 'object' ? directors[speaker] : null;
        const instructions = typeof director?.instructions === 'string' ? director.instructions.trim().slice(0, 2000) : '';
        const extraTones = sanitizeExtraTones(director?.extraTones);
        while (sources[part] === span) {
            const chunk = chunks[part];
            if (preset && speaker && !chunk.style && !span.neutral && context && jobs.length < 6) {
                jobs.push({
                    part,
                    speaker,
                    context,
                    words: chunk.text,
                    urgent: !!span.urgent,
                    roleNames,
                    ...(instructions ? { instructions } : {}),
                    ...(extraTones.length ? { extraTones } : {}),
                });
            }
            part++;
        }
        const prefix = speaker ? speaker + ': ' : span.speaker ? 'Other: ' : '';
        context = (context + '\n' + prefix + span.text).trim().slice(-900);
    }
    return jobs;
}

export function createToneClassifier(lifetime, root = DEFAULT_TTS_ROOT, {
    launch = spawn,
    platform = process.platform,
    exists = fs.existsSync,
} = {}) {
    let child, timer, active;
    function stop() {
        clearTimeout(timer);
        if (active) active.signal.removeEventListener('abort', stop);
        active = null;
        const old = child;
        child = null;
        if (old?.pid && old.exitCode === null) old.kill('SIGKILL');
    }
    lifetime.addEventListener('abort', stop, { once: true });

    function start(binary) {
        const proc = child = launch(binary, [], { stdio: ['pipe', 'pipe', 'ignore'], env: { LANG: 'en_US.UTF-8' } });
        const failed = () => { if (child === proc) stop(); };
        proc.on('error', failed).on('close', failed);
        proc.stdin.on('error', failed);
        proc.stdout.setEncoding('ascii').on('error', failed).on('data', data => {
            if (proc !== child) return;
            if (!active || active.signal.aborted) return stop();
            active.pending += data;
            if (active.pending.length > 128) return stop();
            const lines = active.pending.split('\n');
            active.pending = lines.pop();
            for (const rawValue of lines) {
                const value = rawValue.replace(/\r$/, '').trim().toLowerCase();
                if (!active.parts.length || !/^[a-z-]{1,32}$/.test(value)) return stop();
                const { part, canHurt, ownTears } = active.parts.shift();
                const known = value === 'normal' || styles.includes(value);
                const reject = !known || (value === 'pain' && !canHurt) || (['cry', 'sob'].includes(value) && !ownTears);
                active.accept(part, reject ? 'normal' : value);
            }
            if (!active.parts.length) {
                active.signal.removeEventListener('abort', stop);
                active = null;
                clearTimeout(timer);
                timer = setTimeout(stop, 30000);
                timer.unref();
            }
        });
    }

    return function classify(jobs, accept, signal) {
        if (signal.aborted || lifetime.aborted || !jobs.length || platform !== 'darwin') return;
        const binary = path.join(root || DEFAULT_TTS_ROOT, 'voice-tone');
        if (!child && !exists(binary)) return;
        if (active) stop();
        if (!child) start(binary);
        clearTimeout(timer);
        active = {
            signal, accept, pending: '', parts: jobs.map(j => ({
                part: j.part, canHurt: injury.test(j.context) || injury.test(j.words), ownTears: canCry(j, j.roleNames || []),
            })),
        };
        signal.addEventListener('abort', stop, { once: true });
        timer = setTimeout(stop, 5000);
        timer.unref();
        const input = Buffer.from(JSON.stringify(jobs.map(({ speaker, context, words, instructions, extraTones }) => {
            const cleanInstructions = typeof instructions === 'string' ? instructions.trim().slice(0, 2000) : '';
            const cleanExtra = sanitizeExtraTones(extraTones);
            return {
                speaker, context, words,
                ...(cleanInstructions ? { instructions: cleanInstructions } : {}),
                ...(cleanExtra.length ? { extraTones: cleanExtra } : {}),
            };
        })) + '\n');
        child.stdin.write(input, () => input.fill(0));
    };
}

/* ================================================================== */
/* Cast Sharing Queue                                                 */
/* ================================================================== */
export function createCastQueue() {
    const queue = [];
    let running;
    function pump() {
        if (running) return;
        while (queue.length) {
            const next = queue.shift();
            if (next.signal.aborted) { next.reject(next.signal.reason); continue; }
            running = next;
            next.run(next.signal).then(next.resolve, next.reject).finally(() => {
                running = null;
                pump();
            });
            return;
        }
    }
    return async function request(ctx, key, signal, run) {
        signal.throwIfAborted();
        let item = ctx.pending.get(key);
        if (!item) {
            const controller = new AbortController();
            const lifetime = anySignal([ctx.lifetime.signal, controller.signal]);
            const { promise, resolve, reject } = Promise.withResolvers();
            item = { run, controller, signal: lifetime, promise, resolve, reject, readers: 0 };
            ctx.pending.set(key, item);
            queue.push(item);
            pump();
        }
        item.readers++;
        const client = anySignal([ctx.lifetime.signal, signal]);
        try {
            return await raceAbort(item.promise, client);
        } finally {
            if (!--item.readers) {
                ctx.pending.delete(key);
                const i = queue.indexOf(item);
                if (i !== -1) queue.splice(i, 1);
                item.controller.abort();
            }
        }
    };
}
