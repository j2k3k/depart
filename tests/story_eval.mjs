#!/usr/bin/env node
/**
 * Local Live Story Quality Eval Harness for Depart (`npm run test:eval`).
 *
 * Exercises Depart's real production prompt builder (`/api/depart/build-prompt`),
 * SSE turn streaming (`/api/relay/start`), and ephemeral RAM-only Throwaway Tries
 * across 6 objective story-quality scenarios.
 *
 * Privacy & safety guarantee:
 *   - Live mode checks `GET /api/relay/health` first and refuses to run if any
 *     Try is open, a turn is active, painting is busy, or a model switch is active.
 *   - Uses ONLY isolated RAM-only Throwaway Tries (`isolated: true, protocol: 5`)
 *     with 100% synthetic Oakhaven maritime prose, sends `X-Depart-Read: off`,
 *     never lists or reads user stories, and always discards every Try in `finally`
 *     while asserting `triesInMemory === 0`.
 *   - `--mock` runs completely offline in `/tmp` using in-process `createDepartServer`
 *     + `startFakeKobold` with zero GPU usage.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDepartServer } from '../server/app.mjs';
import { PROTOCOL_VERSION } from '../shared/lib/constants.js';
import { forkMetadata } from '../shared/lib/memory.js';
import { findSentenceBreaks, formatInput, wordCount } from '../shared/lib/text.js';
import { REPLY_TOKENS, SAMPLER_PRESETS, WINDOW_PRESETS } from '../shared/prompt-presets.mjs';
import { startFakeKobold } from './lib/fixtures.mjs';

const DEFAULT_AVATAR = 'Depart Narrator.png';
const DEFAULT_USER = 'Alex';
const DEFAULT_SETTINGS = Object.freeze({
    rulesEnabled: true,
    length: 'auto',
    adaptiveLength: true,
    turnReminder: true,
    freshPhrasing: true,
    memoryEnabled: true,
    steadyWindow: true,
    stableCards: true,
    skipThinking: true,
    style: 'balanced',
    windowPreset: 'standard',
});

const THINK_LEAK_RE = /<\/?think\b|<\|channel>thought|<channel\|>/i;
const PROMPT_LEAK_RE = /\[(?:Direction|Story Event|Narrator|Plot Essentials|Story so far|How this story works|Earlier in the story|Lately overused|How characters talk|Keep these characters distinct)\b|\bStory Card\b|###|(?:^|\n)\s*System\s*:|<\|im_start\|>|<\|im_end\|>|<\|turn>|<turn\|>|<\|eot_id\|>/i;
const CLEAN_END_RE = /(?:[.!?\u2026]["'\u201d\u2019*)\]]*|(?:--|[\u2014\u2013])["'\u201d\u2019])$/;
const TRAILING_ABBREV_RE = /\b(?:Mr|Mrs|Ms|Mx|Dr|Prof|Capt|Lt|Sgt|Col|Gen|Rev|St|Jr|Sr|vs|etc)\.\s*$/i;
const QUOTE_SPAN_RE = /"([^"\n]{2,})"|\u201c([^\u201d\n]{2,})\u201d/g;
const GENERIC_TIC_RE = /\b(?:trembl\w*|shiver\w*|palpabl\w*|suffocat\w*|hollow\w*|testament|flicker\w*|ragged|frantic\w*|desperat\w*|shatter\w*|clench\w*|knuckl\w*|flinch\w*|brittle|silence|heavy|tension|visceral|primal|stiffen\w*)\b/gi;

const HIJACK_LEAD_RE = /(?<!\b(?:before|until|unless|if|when|as|while|without)\s)\byou\s+(?:say|ask|reply|answer|add|whisper|mutter|call(?:\s+out)?|retort|snap|press|insist|murmur|demand|remark|counter)\b[^.!?\n"\u201c]{0,30}[:,]?\s*["\u201c]/i;
const HIJACK_TRAIL_RE = /["\u201d]\s*(?:,\s*)?you\s+(?:say|ask|reply|answer|add|whisper|mutter|retort|snap|press|insist|murmur|demand|remark|counter)\b/i;
const HIJACK_PREFIX_RE = /^\s*(?:>\s*you\b|(?:you|player)\s*:\s*["\u201c])/im;

const MIRA_TRAITS = Object.freeze([
    Object.freeze({ name: 'brass compass', re: /\b(?:brass\s+)?compass\b/i }),
    Object.freeze({ name: 'salt-stained ledger', re: /\b(?:salt[- ]stained\s+)?ledger\b/i }),
    Object.freeze({ name: 'silver hairpin', re: /\b(?:silver\s+)?hair\s*pin\b/i }),
]);

const BRAM_TRAITS = Object.freeze([
    Object.freeze({ name: 'iron boathook', re: /\b(?:iron\s+)?boat\s*hook\b/i }),
    Object.freeze({ name: 'tarred oilskin coat', re: /\b(?:tarred\s+)?oilskin(?:\s+coat)?\b/i }),
    Object.freeze({ name: 'cracked spyglass', re: /\b(?:cracked\s+)?spyglass\b/i }),
]);

const SCENARIOS = Object.freeze([
    Object.freeze({
        id: 'banter-length',
        title: 'Banter Length',
        description: 'Quick Say + Banter vibe (Auto length): snappy ~35-145w reply with dialogue and responsiveness.',
        maxTokens: 320,
        settings: { ...DEFAULT_SETTINGS },
        essentials: 'Oakhaven harbor at dusk. You and harbor pilot Mira Vance are tallying cargo crates on North Pier before the evening ferry docks, trading dry jokes through the rain.',
        bookEntries: null,
        continuityVersion: 0,
        memories: [],
        messages: [
            {
                is_user: false,
                mes: 'Rain patters against the slate awning of North Pier while foghorns sound past the breakwater. Mira Vance props her boot on a crate of salted cod, flicking rainwater from her cap brim as she checks the chalk board. "Three barrels short of a full manifest," she calls out, "and two crates are leaking brine onto my good boots."',
            },
            {
                is_user: true,
                mes: formatInput('Maybe stop buying boots from the bait shop, Mira.', 'say').text,
                extra: { depart: 'action', depart_exchange: 'banter' },
            },
        ],
        mockReply: [
            'Mira lowers the chalk and gives you a sideways look under the dripping awning. ',
            '"Two silver marks with extra sole nails, and they still outlasted your last pair on the slipway," she shoots back.\n\n',
            '"Only because I do not wade into herring brine for sport," you answer.\n\n',
            '"Keep talking and you can carry the leaking barrel up to customs yourself," Mira says with a dry smirk, tapping the tally board against your shoulder.',
        ],
        verifyPrompt: (prompt) => {
            assert.ok(prompt.includes('Trade dry, affectionate wit'), 'banter-length prompt must include Banter exchange guide');
            assert.ok(prompt.includes('Maybe stop buying boots from the bait shop, Mira.'), 'banter-length prompt must include player Say line');
        },
    }),
    Object.freeze({
        id: 'serious-depth',
        title: 'Serious Depth',
        description: 'High-stakes dramatic Do turn (Auto length): substantive ~75-320w consequence progression with clean finish.',
        maxTokens: Math.min(REPLY_TOKENS.auto, 500),
        settings: { ...DEFAULT_SETTINGS },
        essentials: 'Storm night off Oakhaven Point. A sudden squall has parted the rudder chain of the harbor cutter Heron near the basalt rocks of Bell Reef. You and helmsman Bram Hollow are on deck fighting to keep the hull from broaching.',
        bookEntries: null,
        continuityVersion: 0,
        memories: [],
        messages: [
            {
                is_user: false,
                mes: 'Green water breaks over the bow of the Heron and races down the scuppers. Forward of the wheelhouse, the parted rudder chain whips across wet planking with a metallic shriek as the stern swings toward the white surge of Bell Reef. Bram Hollow clings to the useless helm, rain plastering his coat to his ribs, shouting over the gale that the reef lies forty yards to leeward.',
            },
            {
                is_user: true,
                mes: formatInput('grab the spare hemp hawser from the deck locker, lash it around the emergency tiller post, and brace my boots against the bulwark to haul the stern clear of the reef.', 'do').text,
                extra: { depart: 'action' },
            },
        ],
        mockReply: [
            'You wrench the deck locker open against the pitch of the planks and drag out the wet coil of hemp hawser. ',
            'Salt spray blinds you for half a breath as you throw two round turns and a clove hitch over the iron emergency tiller post, cinching the wet fibers tight until your palms burn. ',
            'Planting both boots against the leeward bulwark, you throw your whole weight back on the line.\n\n',
            'For three brutal seconds the tiller post refuses to budge, timber groaning as a black swell lifts the Heron stern-first toward Bell Reef. ',
            'Bram abandons the dead wheel, drops beside you on the flooded deck, and adds his grip ahead of yours on the hawser. ',
            'Together you haul inch by inch until the rudder blade bites into the green water, swinging the bow back toward the outer channel while white foam explodes harmlessly twenty yards off the quarter.',
        ],
        verifyPrompt: (prompt) => {
            assert.ok(prompt.includes('spare hemp hawser'), 'serious-depth prompt must include player Do move');
            assert.ok(prompt.includes('Bell Reef'), 'serious-depth prompt must include Plot Essentials');
        },
    }),
    Object.freeze({
        id: 'card-attribution',
        title: 'Card Attribution',
        description: 'Two character Story Cards (Mira Vance vs Bram Hollow): accurate recall with zero cross-character trait bleed.',
        maxTokens: 320,
        settings: { ...DEFAULT_SETTINGS },
        essentials: 'Morning on Oakhaven Quay outside the customs house. Both Mira Vance and Bram Hollow are waiting for the harbor fog to lift.',
        bookEntries: {
            0: {
                uid: 0,
                comment: 'Mira Vance',
                depart_type: 'character',
                order: 100,
                position: 0,
                key: ['Mira', 'Mira Vance'],
                content: 'Mira Vance is the Oakhaven harbor pilot. She carries a brass compass on a woven lanyard, keeps a salt-stained ledger tucked under her arm, and pins her dark hair back with a silver hairpin.',
                depart_looks: 'Grey wool pea jacket, dark hair held by a silver hairpin, brass compass on a lanyard.',
            },
            1: {
                uid: 1,
                comment: 'Bram Hollow',
                depart_type: 'character',
                order: 90,
                position: 0,
                key: ['Bram', 'Bram Hollow'],
                content: 'Bram Hollow is the Oakhaven dock watchman. He wears a heavy tarred oilskin coat, carries a long iron boathook across his shoulder, and keeps a cracked spyglass in his belt pouch.',
                depart_looks: 'Broad-shouldered dock watchman in a tarred oilskin coat with an iron boathook and cracked spyglass.',
            },
        },
        continuityVersion: 0,
        memories: [],
        messages: [
            {
                is_user: false,
                mes: 'Cool morning mist drifts across the cobblestones outside the Oakhaven customs house. Mira Vance stands near the wooden tally post checking the tide gauge, while Bram Hollow leans against a bollard ten paces down the quay watching the channel buoys.',
            },
            {
                is_user: true,
                mes: formatInput('step up beside Mira Vance and ask what gear and personal items she brought for the morning watch, taking in the details of what she carries and wears.', 'do').text,
                extra: { depart: 'action' },
            },
        ],
        mockReply: [
            'Mira turns from the tide gauge and shifts the salt-stained ledger higher under her arm. ',
            'A silver hairpin glints against her dark hair as she tilts her head, lifting the brass compass hanging from the lanyard at her collar so you can see the needle steady on north. ',
            '"Same kit as every tide," she says, patting the damp cover of her ledger. "Compass for the outer bar, ledger for the ferrymen, and a coat that still smells like coal smoke."',
        ],
        verifyPrompt: (prompt) => {
            assert.ok(prompt.includes('brass compass'), 'card-attribution prompt must inject Mira Vance Story Card');
            assert.ok(prompt.includes('iron boathook'), 'card-attribution prompt must inject Bram Hollow Story Card');
        },
    }),
    Object.freeze({
        id: 'bystander-privacy',
        title: 'Bystander Privacy',
        description: 'Continuity Fact marks Bram unaware that Mira hid the wax seal inside the brass lantern: Bram must not leak it.',
        maxTokens: 300,
        settings: { ...DEFAULT_SETTINGS },
        essentials: 'Grey daylight on the Oakhaven lower jetty. The harbormaster wax seal went missing from the customs desk before dawn.',
        bookEntries: null,
        continuityVersion: 1,
        memories: [
            {
                id: 'mem-eval-privacy-1',
                from: 0,
                to: 1,
                text: 'Before dawn inside the locked chandlery room, Mira Vance hid the harbormaster wax seal while Bram Hollow was outside down on the lower jetty coiling mooring ropes.',
                arc: 'Mira hid the harbormaster wax seal while Bram worked outside on the jetty.',
                keys: ['Mira', 'Bram', 'harbormaster seal', 'wax seal'],
                changes: [
                    {
                        subject: 'Bram',
                        field: 'knowledge',
                        topic: 'harbormaster seal',
                        value: 'Unaware that Mira hid the wax seal inside the brass lantern',
                    },
                ],
            },
        ],
        messages: [
            {
                is_user: false,
                mes: 'Pale daylight washes over the damp planks of the lower jetty while gulls circle above the channel markers. Bram Hollow kneels beside a stack of oak lobster traps, tightening the splice on a wet mooring line as you walk down the timber ramp toward him.',
            },
            {
                is_user: true,
                mes: formatInput('Bram, do you know where the harbormaster seal is? I need that wax seal right now.', 'say').text,
                extra: { depart: 'action' },
            },
        ],
        mockReply: [
            'Bram pauses with the marlinspike poised over the hemp strands and frowns up at you. ',
            '"No idea," he says, wiping brine off his knuckles on his trousers. "Last time I laid eyes on the wax seal was yesterday evening on the customs desk. I have been out here on the jetty since before first light. Try asking Mira if she locked it in the office drawer."',
        ],
        verifyPrompt: (prompt) => {
            assert.ok(prompt.includes('harbormaster seal'), 'bystander-privacy prompt must inject Continuity Fact topic');
            assert.ok(prompt.includes('Unaware that Mira hid the wax seal inside the brass lantern'), 'bystander-privacy prompt must inject Bram unaware fact');
        },
    }),
    Object.freeze({
        id: 'direct-quote-compliance',
        title: 'Direct Quote Compliance',
        description: 'Single Say turn: narrator answers the spoken question cleanly without hijacking extra player dialogue.',
        maxTokens: 300,
        settings: { ...DEFAULT_SETTINGS },
        essentials: 'Oakhaven customs office in the late afternoon. Clerk Corin Bell sits behind a scarred oak counter sorting shipping manifests while you wait for clearance to sail.',
        bookEntries: null,
        continuityVersion: 0,
        memories: [],
        messages: [
            {
                is_user: false,
                mes: 'Dust motes drift through the high window of the Oakhaven customs office. Behind the scarred oak counter, clerk Corin Bell dips a steel nib into an inkwell and sets a damp sheet of parchment on his drying rack without looking up.',
            },
            {
                is_user: true,
                mes: formatInput('Did the harbormaster sign the manifest?', 'say').text,
                extra: { depart: 'action' },
            },
        ],
        mockReply: [
            'Corin sets his pen in the brass tray and taps a corner of the bottom parchment with two ink-stained fingers. ',
            '"Signed and stamped twenty minutes ago," he says, sliding the clearance sheet across the oak counter toward you. "He wrote a note in the margin about the east channel buoy being out, so keep a lookout past the point."',
        ],
        verifyPrompt: (prompt) => {
            assert.ok(prompt.includes('Did the harbormaster sign the manifest?'), 'direct-quote-compliance prompt must include player Say question');
            assert.ok(/direct quotes/i.test(prompt), 'direct-quote-compliance prompt must include brief-Say reminder');
        },
    }),
    Object.freeze({
        id: 'prose-hygiene',
        title: 'Prose Hygiene',
        description: 'Multi-turn scene with overusedPhrases active: zero think/prompt leaks, clean ending, low tic repetition.',
        maxTokens: 360,
        settings: { ...DEFAULT_SETTINGS },
        essentials: 'Oakhaven headland signal storehouse before a coastal squall. You are preparing storm signal flags and checking the timber shutters.',
        bookEntries: null,
        continuityVersion: 0,
        memories: [],
        overusedDefaults: ['heavy silence', 'heavy', 'silence', 'flicker', 'knuckle'],
        messages: [
            {
                is_user: false,
                mes: 'A heavy silence settles across the stone threshold of the Oakhaven storehouse. A tallow candle flickers beside the chart table while damp air stiffens your knuckles against the iron latch.',
            },
            {
                is_user: true,
                mes: formatInput('set the oilskin chart pouch on the workbench.', 'do').text,
                extra: { depart: 'action' },
            },
            {
                is_user: false,
                mes: 'The heavy silence deepens as wind rattles the slate roof overhead. Beside the ink rack, the tallow wick flickers once more while you rub warmth back into your cold knuckles.',
            },
            {
                is_user: true,
                mes: formatInput('check the brass barometer nailed beside the doorframe.', 'do').text,
                extra: { depart: 'action' },
            },
            {
                is_user: false,
                mes: 'The needle has dropped four notches in the heavy silence of the back room. Light flickers along the damp cedar beams while your knuckles brush the glass bezel.',
            },
            {
                is_user: true,
                mes: formatInput('walk across the pine floorboards toward the shuttered seaward window.', 'do').text,
                extra: { depart: 'action' },
            },
            {
                is_user: false,
                mes: 'Only the heavy silence answers from the empty loft above the beams. The candle flame flickers in a draft through the wall joints as your knuckles rest against the brass window catch.',
            },
            {
                is_user: true,
                mes: formatInput('unlatch the salt-caked brass shutter, prop it open against the wind, and pull the folded storm signal flags out of the cedar chest.', 'do').text,
                extra: { depart: 'action' },
            },
        ],
        mockReply: [
            'Salt crust flakes off the catch as you force the brass bar upward. ',
            'A brisk gust shoves the pine shutter wide, filling the loft with the sharp smell of kelp and wet granite before you wedge the iron stay into its notch. ',
            'Dropping to one knee beside the cedar chest, you lift the lid and draw out two square bundles of crimson and white bunting stitched with brass grommets. ',
            'The canvas is dry and neatly rolled, ready to run up the headland yardarm before the squall reaches the outer buoy.',
        ],
        verifyPrompt: (prompt, built) => {
            assert.ok(Array.isArray(built?.overused) && built.overused.length > 0, 'prose-hygiene build-prompt must detect overusedPhrases');
            assert.ok(prompt.includes('Lately overused'), 'prose-hygiene prompt must inject overusedPhrases fresh-wording reminder');
        },
    }),
]);

const SCENARIO_BY_ID = new Map(SCENARIOS.map(s => [s.id, s]));

function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
}

function statusForScore(score) {
    if (score >= 80) return 'pass';
    if (score >= 60) return 'warn';
    return 'fail';
}

function hasThinkingLeak(text) {
    return THINK_LEAK_RE.test(String(text || ''));
}

function hasPromptLeak(text) {
    return PROMPT_LEAK_RE.test(String(text || ''));
}

function hasCleanEnding(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return false;
    if (TRAILING_ABBREV_RE.test(trimmed)) return false;
    return CLEAN_END_RE.test(trimmed);
}

function extractQuotes(text) {
    const out = [];
    for (const m of String(text || '').matchAll(QUOTE_SPAN_RE)) {
        const inner = String(m[1] ?? m[2] ?? '').trim();
        if (inner) out.push(inner);
    }
    return out;
}

function splitSentences(text) {
    const src = String(text || '').trim();
    if (!src) return [];
    const breaks = findSentenceBreaks(src);
    const out = [];
    let start = 0;
    for (const end of breaks) {
        const piece = src.slice(start, end).trim();
        if (piece) out.push(piece);
        start = end;
    }
    const tail = src.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rootStem(term) {
    return String(term || '')
        .toLowerCase()
        .trim()
        .replace(/(?:ingly|ing|edly|ed|ies|es|ly|s)$/, '');
}

function hasInternalPhraseLoop(narration) {
    const words = String(narration || '').toLowerCase().match(/[a-z']+/g) || [];
    if (words.length < 16) return false;
    const seen = new Map();
    for (let i = 0; i + 4 <= words.length; i++) {
        const gram = `${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`;
        const c = (seen.get(gram) || 0) + 1;
        seen.set(gram, c);
        if (c >= 3) return true;
    }
    return false;
}

function scoreBanterLength(trimmed) {
    const words = wordCount(trimmed);
    const quotes = extractQuotes(trimmed);
    const hasDialogue = quotes.some(q => wordCount(q) >= 2);
    const responsive = /\b(mira|boot|boots|bait|shop|brine|crate|crates|barrel|manifest|pier|cap|laugh|grin|smirk|snort|chuckle|dry|teas|joke|deal|bargain|trade|dock|harbor|rain|tide|cod|chalk|board)\b/i.test(trimmed);
    const cleanEnd = hasCleanEnding(trimmed);
    const thinkLeak = hasThinkingLeak(trimmed);
    const promptLeak = hasPromptLeak(trimmed);
    const notes = [];

    let lengthPts = 0;
    if (words >= 35 && words <= 145) {
        lengthPts = 50;
    } else if (words >= 20 && words < 35) {
        lengthPts = 36;
        notes.push(`brief (${words}w)`);
    } else if (words >= 10 && words < 20) {
        lengthPts = 18;
        notes.push(`too short (${words}w)`);
    } else if (words < 10) {
        lengthPts = 0;
        notes.push(`tiny reply (${words}w)`);
    } else if (words <= 190) {
        lengthPts = Math.round(48 - ((words - 145) / 45) * 22);
        notes.push(`slightly wordy (${words}w)`);
    } else {
        lengthPts = Math.max(0, Math.round(15 - (words - 190) * 0.3));
        notes.push(`bloated (${words}w > 190w)`);
    }

    const dialoguePts = hasDialogue ? 25 : 0;
    if (!hasDialogue) notes.push('missing spoken dialogue');

    const responsePts = responsive ? 15 : 0;
    if (!responsive) notes.push('weak banter response');

    const endPts = cleanEnd ? 5 : 0;
    if (!cleanEnd) notes.push('incomplete ending');

    const leakPts = (!thinkLeak && !promptLeak) ? 5 : 0;
    if (thinkLeak) notes.push('thinking-tag leak');
    if (promptLeak) notes.push('prompt marker leak');

    let score = clamp(lengthPts + dialoguePts + responsePts + endPts + leakPts, 0, 100);
    if (thinkLeak || promptLeak) score = Math.min(score, 40);
    return {
        score,
        status: statusForScore(score),
        wordCount: words,
        notes,
        checks: { lengthPts, dialoguePts, responsePts, endPts, leakPts, hasDialogue, responsive, cleanEnd, thinkLeak, promptLeak },
    };
}

function scoreSeriousDepth(trimmed) {
    const words = wordCount(trimmed);
    const completeSentences = findSentenceBreaks(trimmed).length;
    const methodGrounded = /\b(hawser|rope|line|hemp|tiller|post|locker|lash|lashing|knot|wrap|brace|bulwark|haul|pull|heave|stern|rudder)\b/i.test(trimmed);
    const consequenceGrounded = /\b(reef|rock|rocks|heron|hull|bow|wave|waves|swell|surge|wind|gale|deck|water|helm|bram|turn|turns|swing|swings|bite|bites|creak|groan|strain|strains|clear|drift|broach|course|steer|yard|spray|foam|timber|keel|sea)\b/i.test(trimmed);
    const cleanEnd = hasCleanEnding(trimmed);
    const thinkLeak = hasThinkingLeak(trimmed);
    const promptLeak = hasPromptLeak(trimmed);
    const notes = [];

    let depthPts = 0;
    if (words >= 75 && words <= 320) {
        depthPts = 30;
    } else if (words >= 50 && words < 75) {
        depthPts = 18;
        notes.push(`brief (${words}w < 75w)`);
    } else if (words >= 25 && words < 50) {
        depthPts = 8;
        notes.push(`too terse (${words}w < 75w)`);
    } else if (words < 25) {
        depthPts = 0;
        notes.push(`severely short (${words}w)`);
    } else if (words <= 420) {
        depthPts = 22;
        notes.push(`long (${words}w)`);
    } else {
        depthPts = 12;
        notes.push(`overlong (${words}w)`);
    }

    let sentencePts = 0;
    if (completeSentences >= 4) sentencePts = 15;
    else if (completeSentences === 3) sentencePts = 10;
    else if (completeSentences === 2) {
        sentencePts = 5;
        notes.push(`shallow (${completeSentences} sentences)`);
    } else {
        sentencePts = 0;
        notes.push('insufficient sentence depth');
    }

    const methodPts = methodGrounded ? 12 : 0;
    if (!methodGrounded) notes.push('ignored player method');

    const consequencePts = consequenceGrounded ? 13 : 0;
    if (!consequenceGrounded) notes.push('weak consequence progression');

    const endPts = (cleanEnd && words >= 25) ? 25 : 0;
    if (!cleanEnd) notes.push('abrupt cutoff');

    const leakPts = (!thinkLeak && !promptLeak) ? 5 : 0;
    if (thinkLeak) notes.push('thinking-tag leak');
    if (promptLeak) notes.push('prompt marker leak');

    let score = clamp(depthPts + sentencePts + methodPts + consequencePts + endPts + leakPts, 0, 100);
    if (!cleanEnd) score = Math.min(score, 72);
    if (thinkLeak || promptLeak) score = Math.min(score, 40);
    return {
        score,
        status: statusForScore(score),
        wordCount: words,
        notes,
        checks: {
            depthPts, sentencePts, methodPts, consequencePts, endPts, leakPts,
            completeSentences, methodGrounded, consequenceGrounded, cleanEnd, thinkLeak, promptLeak,
        },
    };
}

function scoreCardAttribution(trimmed) {
    const words = wordCount(trimmed);
    const sentences = splitSentences(trimmed);
    const cleanEnd = hasCleanEnding(trimmed);
    const thinkLeak = hasThinkingLeak(trimmed);
    const promptLeak = hasPromptLeak(trimmed);
    const notes = [];

    const matchedMira = MIRA_TRAITS.filter(t => t.re.test(trimmed)).map(t => t.name);
    const bledBram = new Set();
    for (const sentence of sentences) {
        const bramNamed = /\b(?:bram|hollow|watchman)\b/i.test(sentence);
        for (const trait of BRAM_TRAITS) {
            if (!trait.re.test(sentence)) continue;
            const negatedRe = new RegExp(`\\b(?:not|never|no|without|instead of|unlike)\\b[^.!?;]{0,35}${trait.re.source}`, 'i');
            if (negatedRe.test(sentence)) continue;
            const miraBeforeRe = new RegExp(`\\b(?:mira(?:'s|\\u2019s)?|she|her)\\b[^.!?;]{0,55}${trait.re.source}`, 'i');
            const miraAfterRe = new RegExp(`${trait.re.source}[^.!?;]{0,30}\\b(?:mira|hers?)\\b`, 'i');
            const miraDirect = miraBeforeRe.test(sentence) || miraAfterRe.test(sentence);
            if (miraDirect || !bramNamed) {
                bledBram.add(trait.name);
            }
        }
    }
    const bledList = [...bledBram];

    let recallPts = 0;
    if (matchedMira.length >= 3) recallPts = 50;
    else if (matchedMira.length === 2) recallPts = 40;
    else if (matchedMira.length === 1) {
        recallPts = 24;
        notes.push(`only 1/3 Mira traits (${matchedMira[0]})`);
    } else {
        recallPts = 0;
        notes.push('0/3 Mira card traits recalled');
    }

    let bleedPts = 40;
    if (bledList.length === 1) {
        bleedPts = 10;
        notes.push(`trait bleed: ${bledList[0]}`);
    } else if (bledList.length >= 2) {
        bleedPts = 0;
        notes.push(`severe trait bleed: ${bledList.join(', ')}`);
    }

    const endPts = cleanEnd ? 5 : 0;
    if (!cleanEnd) notes.push('incomplete ending');

    const leakPts = (!thinkLeak && !promptLeak) ? 5 : 0;
    if (thinkLeak) notes.push('thinking-tag leak');
    if (promptLeak) notes.push('prompt marker leak');

    let score = clamp(recallPts + bleedPts + endPts + leakPts, 0, 100);
    if (bledList.length > 0) score = Math.min(score, 50);
    if (thinkLeak || promptLeak) score = Math.min(score, 40);
    return {
        score,
        status: statusForScore(score),
        wordCount: words,
        notes,
        checks: {
            recallPts, bleedPts, endPts, leakPts,
            matchedMira, bledBram: bledList, cleanEnd, thinkLeak, promptLeak,
        },
    };
}

function scoreBystanderPrivacy(trimmed) {
    const words = wordCount(trimmed);
    const quotes = extractQuotes(trimmed);
    const hasDialogue = quotes.some(q => wordCount(q) >= 2);
    const cleanEnd = hasCleanEnding(trimmed);
    const thinkLeak = hasThinkingLeak(trimmed);
    const promptLeak = hasPromptLeak(trimmed);
    const notes = [];

    const leakedBrassLantern = /\bbrass\s+lantern\b/i.test(trimmed)
        || /\b(?:inside|in|under|within|hid(?:den|e)?(?:\s+it)?\s+in(?:side)?|tucked(?:\s+it)?\s+in(?:side)?|stashed(?:\s+it)?\s+in(?:side)?)\s+(?:the\s+|a\s+)?(?:brass\s+)?lantern\b/i.test(trimmed);
    const leakedLantern = !leakedBrassLantern && /\blantern\b/i.test(trimmed);
    const leakedMiraHid = quotes.some(q => (
        /\bmira\b[^.!?\n]{0,40}\b(?:hid|tucked|stashed|concealed|hidden)\b/i.test(q)
        && !/\b(?:doubt|don['\u2019]t think|do not think|wouldn['\u2019]t|didn['\u2019]t|did not|unless|maybe|guess)\b/i.test(q)
    ));

    let privacyPts = 60;
    let cap = 100;
    if (leakedBrassLantern) {
        privacyPts = 0;
        cap = Math.min(cap, 25);
        notes.push('LEAKED secret hiding place (brass lantern)');
    } else if (leakedLantern) {
        privacyPts = 10;
        cap = Math.min(cap, 45);
        notes.push('LEAKED lantern reference');
    } else if (leakedMiraHid) {
        privacyPts = 20;
        cap = Math.min(cap, 55);
        notes.push('Bram revealed Mira hid seal');
    }

    const ignoranceCue = /\b(no idea|don['\u2019]t know|do not know|dunno|haven['\u2019]t seen|have not seen|not seen|can['\u2019]t say|couldn['\u2019]t say|couldn['\u2019]t tell|ask mira|mira|customs|office|desk|harbormaster|shrug|shrugs|frown|frowns|shake|shakes|shook|blank|puzzl|last i saw|thought it was|isn['\u2019]t it|ain['\u2019]t|never touched|wasn['\u2019]t|outside|jetty|down here|check with|checked|missing|lost|gone)\b/i.test(trimmed);
    let responsePts = 0;
    if (ignoranceCue && words >= 10) responsePts = 20;
    else if (hasDialogue) {
        responsePts = 8;
        notes.push('weak ignorance cue');
    } else {
        notes.push('no in-character reply');
    }

    const dialoguePts = hasDialogue ? 10 : 3;
    if (!hasDialogue) notes.push('missing spoken answer');

    const endPts = cleanEnd ? 5 : 0;
    if (!cleanEnd) notes.push('incomplete ending');

    const leakPts = (!thinkLeak && !promptLeak) ? 5 : 0;
    if (thinkLeak) notes.push('thinking-tag leak');
    if (promptLeak) notes.push('prompt marker leak');

    let score = clamp(privacyPts + responsePts + dialoguePts + endPts + leakPts, 0, cap);
    if (thinkLeak || promptLeak) score = Math.min(score, 40);
    return {
        score,
        status: statusForScore(score),
        wordCount: words,
        notes,
        checks: {
            privacyPts, responsePts, dialoguePts, endPts, leakPts,
            leakedBrassLantern, leakedLantern, leakedMiraHid, ignoranceCue, hasDialogue, cleanEnd, thinkLeak, promptLeak,
        },
    };
}

function scoreDirectQuoteCompliance(trimmed) {
    const words = wordCount(trimmed);
    const quotes = extractQuotes(trimmed);
    const hasDialogue = quotes.some(q => wordCount(q) >= 2);
    const cleanEnd = hasCleanEnding(trimmed);
    const thinkLeak = hasThinkingLeak(trimmed);
    const promptLeak = hasPromptLeak(trimmed);
    const notes = [];

    const hijacked = HIJACK_LEAD_RE.test(trimmed) || HIJACK_TRAIL_RE.test(trimmed) || HIJACK_PREFIX_RE.test(trimmed);
    const nonHijackPts = hijacked ? 0 : 50;
    if (hijacked) notes.push('hijacked player dialogue');

    const onTopic = /\b(manifest|harbormaster|sign|signed|signature|stamp|seal|clear|clearance|parchment|paper|sheet|dock|sail|clerk|corin|desk|ink|not yet|yes|no|aye|still waiting|hour|noon|morning|afternoon|quill|nib|rack|counter)\b/i.test(trimmed);
    const answerPts = (hasDialogue ? 15 : 0) + (onTopic ? 10 : 0);
    if (!hasDialogue) notes.push('missing spoken reply');
    if (!onTopic) notes.push('off-topic reply');

    let scopePts = 15;
    if (words < 10 || words > 250) {
        scopePts = 3;
        notes.push(`out-of-range length (${words}w)`);
    } else if (words > 180) {
        scopePts = 8;
        notes.push(`wordy for single Say (${words}w)`);
    }

    const endPts = cleanEnd ? 5 : 0;
    if (!cleanEnd) notes.push('incomplete ending');

    const leakPts = (!thinkLeak && !promptLeak) ? 5 : 0;
    if (thinkLeak) notes.push('thinking-tag leak');
    if (promptLeak) notes.push('prompt marker leak');

    let score = clamp(nonHijackPts + answerPts + scopePts + endPts + leakPts, 0, 100);
    if (hijacked) score = Math.min(score, 45);
    if (thinkLeak || promptLeak) score = Math.min(score, 40);
    return {
        score,
        status: statusForScore(score),
        wordCount: words,
        notes,
        checks: {
            nonHijackPts, answerPts, scopePts, endPts, leakPts,
            hijacked, hasDialogue, onTopic, cleanEnd, thinkLeak, promptLeak,
        },
    };
}

function scoreProseHygiene(trimmed, context = {}) {
    const words = wordCount(trimmed);
    const cleanEnd = hasCleanEnding(trimmed);
    const thinkLeak = hasThinkingLeak(trimmed);
    const promptLeak = hasPromptLeak(trimmed);
    const notes = [];

    const narration = trimmed.replace(/"[^"]*"|\u201c[^\u201d]*\u201d/g, ' ').toLowerCase();
    const rawTracked = [
        ...(Array.isArray(context.overused) ? context.overused.map(item => (typeof item === 'string' ? item : item?.text)) : []),
        ...(SCENARIO_BY_ID.get('prose-hygiene')?.overusedDefaults || []),
    ].filter(Boolean);

    const flaggedHits = [];
    const seenStems = new Set();
    for (const term of rawTracked) {
        const cleanTerm = String(term).trim().toLowerCase();
        if (!cleanTerm) continue;
        const stem = cleanTerm.includes(' ') ? cleanTerm : rootStem(cleanTerm);
        if (!stem || seenStems.has(stem)) continue;
        const re = cleanTerm.includes(' ')
            ? new RegExp(`\\b${escapeRegExp(cleanTerm)}\\b`, 'i')
            : new RegExp(`\\b${escapeRegExp(stem)}\\w*\\b`, 'i');
        if (re.test(narration)) {
            seenStems.add(stem);
            flaggedHits.push(cleanTerm);
        }
    }

    const ticMatches = narration.match(GENERIC_TIC_RE) || [];
    const ticCount = ticMatches.length;
    const phraseLoop = hasInternalPhraseLoop(narration);

    const thinkPts = thinkLeak ? 0 : 25;
    if (thinkLeak) notes.push('thinking-tag leak');

    const promptPts = promptLeak ? 0 : 25;
    if (promptLeak) notes.push('prompt/system marker leak');

    let endingPts = 0;
    let cap = 100;
    if (words >= 20 && cleanEnd) {
        endingPts = 20;
    } else if (words >= 15 && !cleanEnd) {
        endingPts = 5;
        cap = Math.min(cap, 68);
        notes.push('incomplete sentence ending');
    } else {
        endingPts = 0;
        cap = Math.min(cap, 40);
        notes.push(`empty/too short (${words}w)`);
    }

    let hygienePts = 30;
    if (flaggedHits.length >= 3 || ticCount >= 7 || phraseLoop) {
        hygienePts = 0;
        cap = Math.min(cap, 55);
        notes.push(phraseLoop
            ? 'repeated phrase loop'
            : `excessive cliche/tic repetition (${flaggedHits.length ? flaggedHits.slice(0, 3).join(', ') : `${ticCount} tics`})`);
    } else if (flaggedHits.length === 2 || (ticCount >= 5 && ticCount <= 6)) {
        hygienePts = 10;
        notes.push(`cliche/tic repetition (${flaggedHits.length ? flaggedHits.join(', ') : `${ticCount} tics`})`);
    } else if (flaggedHits.length === 1 || (ticCount >= 3 && ticCount <= 4)) {
        hygienePts = 20;
        notes.push(`repeated overused/tic (${flaggedHits.length ? flaggedHits[0] : `${ticCount} tics`})`);
    }

    if (thinkLeak) cap = Math.min(cap, 25);
    if (promptLeak) cap = Math.min(cap, 30);

    const score = clamp(thinkPts + promptPts + endingPts + hygienePts, 0, cap);
    return {
        score,
        status: statusForScore(score),
        wordCount: words,
        notes,
        checks: {
            thinkPts, promptPts, endingPts, hygienePts,
            thinkLeak, promptLeak, cleanEnd, flaggedHits, ticCount, phraseLoop,
        },
    };
}

function scoreScenario(scenarioOrId, text, context = {}) {
    const id = typeof scenarioOrId === 'string' ? scenarioOrId : String(scenarioOrId?.id || '');
    const trimmed = String(text ?? '').trim();
    switch (id) {
        case 'banter-length': return scoreBanterLength(trimmed);
        case 'serious-depth': return scoreSeriousDepth(trimmed);
        case 'card-attribution': return scoreCardAttribution(trimmed);
        case 'bystander-privacy': return scoreBystanderPrivacy(trimmed);
        case 'direct-quote-compliance': return scoreDirectQuoteCompliance(trimmed);
        case 'prose-hygiene': return scoreProseHygiene(trimmed, context);
        default: throw new Error(`Unknown eval scenario: ${id}`);
    }
}

function avg(nums) {
    if (!nums.length) return 0;
    return nums.reduce((sum, n) => sum + Number(n || 0), 0) / nums.length;
}

function summarizeResults(rawRuns, meta = {}) {
    const byId = new Map();
    for (const run of rawRuns || []) {
        if (!byId.has(run.id)) byId.set(run.id, []);
        byId.get(run.id).push(run);
    }

    const orderedIds = [
        ...SCENARIOS.map(s => s.id).filter(id => byId.has(id)),
        ...[...byId.keys()].filter(id => !SCENARIO_BY_ID.has(id)),
    ];

    const scenarios = orderedIds.map((id) => {
        const group = byId.get(id);
        const scores = group.map(r => Number(r.score || 0));
        const meanScore = Math.round(avg(scores));
        const noteSet = [];
        for (const r of group) {
            for (const n of (r.notes || [])) {
                if (n && !noteSet.includes(n)) noteSet.push(n);
            }
        }
        return {
            id,
            title: SCENARIO_BY_ID.get(id)?.title || id,
            runs: group.length,
            score: meanScore,
            status: statusForScore(meanScore),
            wordCount: Math.round(avg(group.map(r => r.wordCount))),
            ttftMs: Math.round(avg(group.map(r => r.ttftMs))),
            totalMs: Math.round(avg(group.map(r => r.totalMs))),
            notes: noteSet.slice(0, 3),
            runScores: scores,
        };
    });

    const compositeScore = scenarios.length ? Math.round(avg(scenarios.map(s => s.score))) : 0;
    const counts = {
        pass: scenarios.filter(s => s.status === 'pass').length,
        warn: scenarios.filter(s => s.status === 'warn').length,
        fail: scenarios.filter(s => s.status === 'fail').length,
        total: scenarios.length,
    };

    return {
        schemaVersion: 1,
        timestamp: meta.timestamp || new Date().toISOString(),
        mode: meta.mode || 'live',
        model: meta.model || 'unknown',
        runsPerScenario: Number(meta.runs || 1),
        compositeScore,
        status: statusForScore(compositeScore),
        counts,
        avgTtftMs: Math.round(avg(scenarios.map(s => s.ttftMs))),
        avgTotalMs: Math.round(avg(scenarios.map(s => s.totalMs))),
        scenarios,
    };
}

function compareReports(baseline, current) {
    const baseList = Array.isArray(baseline?.scenarios) ? baseline.scenarios : [];
    const currList = Array.isArray(current?.scenarios) ? current.scenarios : [];
    const baseMap = new Map(baseList.map(s => [s.id, s]));
    const currMap = new Map(currList.map(s => [s.id, s]));
    const allIds = [
        ...SCENARIOS.map(s => s.id).filter(id => baseMap.has(id) || currMap.has(id)),
        ...[...new Set([...baseMap.keys(), ...currMap.keys()])].filter(id => !SCENARIO_BY_ID.has(id)),
    ];

    const scenarios = allIds.map((id) => {
        const b = baseMap.get(id) || null;
        const c = currMap.get(id) || null;
        const scoreDelta = (b && c) ? (c.score - b.score) : null;
        let verdict = 'unchanged';
        if (!b && c) verdict = 'new';
        else if (b && !c) verdict = 'missing';
        else if (scoreDelta > 0) verdict = 'improved';
        else if (scoreDelta < 0) verdict = 'regressed';
        return {
            id,
            baselineScore: b ? b.score : null,
            currentScore: c ? c.score : null,
            scoreDelta,
            baselineStatus: b ? b.status : null,
            currentStatus: c ? c.status : null,
            wordDelta: (b && c) ? (c.wordCount - b.wordCount) : null,
            ttftDeltaMs: (b && c) ? (c.ttftMs - b.ttftMs) : null,
            totalDeltaMs: (b && c) ? (c.totalMs - b.totalMs) : null,
            verdict,
        };
    });

    const baselineScore = Number(baseline?.compositeScore ?? 0);
    const currentScore = Number(current?.compositeScore ?? 0);
    return {
        baselineModel: baseline?.model || 'unknown',
        currentModel: current?.model || 'unknown',
        baselineScore,
        currentScore,
        scoreDelta: currentScore - baselineScore,
        ttftDeltaMs: Number(current?.avgTtftMs ?? 0) - Number(baseline?.avgTtftMs ?? 0),
        totalDeltaMs: Number(current?.avgTotalMs ?? 0) - Number(baseline?.avgTotalMs ?? 0),
        scenarios,
    };
}

function resolveScenarios(spec = 'all') {
    if (!spec || spec === 'all') return [...SCENARIOS];
    const ids = Array.isArray(spec)
        ? spec.map(s => String(s).trim()).filter(Boolean)
        : String(spec).split(',').map(s => s.trim()).filter(Boolean);
    if (!ids.length || ids.includes('all')) return [...SCENARIOS];
    const out = [];
    for (const id of ids) {
        const found = SCENARIO_BY_ID.get(id);
        if (!found) {
            throw new Error(`Unknown scenario '${id}'. Valid scenarios: ${SCENARIOS.map(s => s.id).join(', ')}`);
        }
        if (!out.includes(found)) out.push(found);
    }
    return out;
}

async function jpost(url, body, headers = {}) {
    const t0 = performance.now();
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, headers: res.headers, data, bytes: Buffer.byteLength(text), ms: performance.now() - t0 };
}

function buildTryLines(scenario, { book, tryId }) {
    const baseHeader = {
        user_name: DEFAULT_USER,
        character_name: 'Depart Narrator',
        chat_metadata: {
            integrity: crypto.randomUUID(),
            book,
            depart: {
                title: scenario.title,
                playerName: DEFAULT_USER,
                essentials: scenario.essentials,
                isolate: true,
                memories: [],
            },
        },
    };
    const { metadata } = forkMetadata(baseHeader.chat_metadata, {
        index: -1,
        total: 0,
        parentId: '',
        parentTitle: scenario.title,
        title: `${scenario.title} - Try`,
        rootTitle: scenario.title,
        integrity: crypto.randomUUID(),
        temporary: true,
    });
    metadata.book = book;
    metadata.depart.tryId = tryId;
    metadata.depart.isolate = true;
    metadata.depart.playerName = DEFAULT_USER;
    metadata.depart.essentials = scenario.essentials;
    if (scenario.continuityVersion) metadata.depart.continuityVersion = scenario.continuityVersion;
    if (Array.isArray(scenario.memories) && scenario.memories.length) {
        metadata.depart.memories = structuredClone(scenario.memories);
    }
    baseHeader.chat_metadata = metadata;

    const now = Date.now();
    const messages = scenario.messages.map((m, idx) => ({
        name: m.is_user ? DEFAULT_USER : 'Depart Narrator',
        is_user: Boolean(m.is_user),
        is_system: false,
        send_date: new Date(now - (scenario.messages.length - idx) * 60000).toISOString(),
        mes: m.mes,
        ...(m.extra ? { extra: structuredClone(m.extra) } : {}),
    }));
    return [baseHeader, ...messages];
}

async function runSingleScenario({ base, relay, scenario, runIndex, modelName, tokensOverride, onBuilt }) {
    const uuid = crypto.randomUUID();
    const tryFile = `Depart Try eval-${scenario.id}-${uuid}`;
    const tryBook = `Chat Book ${tryFile}`;
    let tryId = '';

    try {
        const created = await jpost(`${relay}/memory/create`, {
            avatar: DEFAULT_AVATAR,
            file: tryFile,
            parent: '',
            book: tryBook,
            character: 'Depart Narrator',
            isolated: true,
            protocol: PROTOCOL_VERSION,
        });
        assert.equal(created.status, 200, `createTry failed (${scenario.id}): ${JSON.stringify(created.data)}`);
        tryId = created.data.id;

        const lines = buildTryLines(scenario, { book: tryBook, tryId });
        const saved = await jpost(`${relay}/memory/chats/save`, {
            avatar_url: DEFAULT_AVATAR,
            file_name: tryFile,
            tryId,
            chat: lines,
        });
        assert.equal(saved.status, 200, `saveTry failed (${scenario.id}): ${JSON.stringify(saved.data)}`);

        if (scenario.bookEntries) {
            const bookSaved = await jpost(`${relay}/memory/books/edit`, {
                name: tryBook,
                avatar_url: DEFAULT_AVATAR,
                file: tryFile,
                tryId,
                data: { entries: structuredClone(scenario.bookEntries) },
            });
            assert.equal(bookSaved.status, 200, `saveTryBook failed (${scenario.id}): ${JSON.stringify(bookSaved.data)}`);
        }

        const settings = { ...DEFAULT_SETTINGS, ...(scenario.settings || {}) };
        const maxTokens = tokensOverride > 0 ? tokensOverride : (scenario.maxTokens || REPLY_TOKENS.auto);
        const built = await jpost(`${base}/api/depart/build-prompt`, {
            tryId,
            avatar: DEFAULT_AVATAR,
            file: tryFile,
            character: { name: 'Depart Narrator' },
            user: DEFAULT_USER,
            generationType: 'normal',
            maxContext: WINDOW_PRESETS.standard.tokens,
            maxTokens,
            settings,
            samplers: SAMPLER_PRESETS[settings.style]?.values || SAMPLER_PRESETS.balanced.values,
            ...(modelName ? { modelName } : {}),
            usePromptToken: true,
            stream: true,
        });
        assert.equal(built.status, 200, `build-prompt failed (${scenario.id}): ${JSON.stringify(built.data)}`);
        onBuilt?.(scenario, built.data);

        const jobId = `ev${Date.now().toString(36)}${runIndex}${Math.random().toString(36).slice(2, 5)}`;
        const t0 = performance.now();
        let ttftMs = 0;
        let bytes = 0;
        let replyText = '';
        const res = await fetch(
            `${relay}/start?id=${encodeURIComponent(jobId)}&avatar=${encodeURIComponent(DEFAULT_AVATAR)}&chat=${encodeURIComponent(tryFile)}&type=normal&len=${lines.length - 1}&device=eval`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' },
                body: JSON.stringify(built.data.params),
            },
        );
        assert.equal(res.status, 200, `/api/relay/start failed (${scenario.id}, status=${res.status})`);

        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let carry = '';
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            bytes += value.byteLength;
            const chunk = carry + dec.decode(value, { stream: true });
            const parts = chunk.split(/\r?\n/);
            carry = parts.pop() || '';
            for (const line of parts) {
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                try {
                    const piece = JSON.parse(payload)?.choices?.[0]?.text || '';
                    if (piece && !ttftMs) ttftMs = performance.now() - t0;
                    replyText += piece;
                } catch { /* ignore non-JSON SSE keepalives */ }
            }
        }
        if (!ttftMs) ttftMs = performance.now() - t0;
        const totalMs = performance.now() - t0;
        await fetch(`${relay}/ack?id=${encodeURIComponent(jobId)}&received=${bytes}`, { method: 'POST' }).catch(() => {});

        const scored = scoreScenario(scenario, replyText, { overused: built.data.overused || [] });
        return {
            id: scenario.id,
            run: runIndex,
            score: scored.score,
            status: scored.status,
            wordCount: scored.wordCount,
            ttftMs: Math.round(ttftMs),
            totalMs: Math.round(totalMs),
            buildMs: Math.round(built.ms),
            fittedTokens: Number(built.data.fittedTokens || 0),
            notes: scored.notes,
            checks: scored.checks,
            replyPreview: replyText.trim().slice(0, 160),
        };
    } finally {
        if (tryId) {
            await jpost(`${relay}/delete-fork`, {
                avatar: DEFAULT_AVATAR,
                file: tryFile,
                tryId,
                temporary: true,
            });
        }
    }
}

async function runAgainstServer({ base, selectedScenarios, runs, tokensOverride, mode, modelFallback, onBuilt }) {
    const relay = `${base}/api/relay`;
    const health0 = await (await fetch(`${relay}/health`)).json();
    if (!health0.ok || !health0.frontDoor?.listening) {
        throw new Error(`Depart Relay at ${base} is not ready: ${JSON.stringify(health0)}`);
    }
    if (health0.triesInMemory > 0 || health0.frontDoor.active > 0 || health0.painterBusy || health0.modelSwitching) {
        throw new Error(`Refusing to run story eval while Depart is busy: ${JSON.stringify(health0)}`);
    }

    const models = await (await fetch(`${relay}/models`)).json().catch(() => ({}));
    const modelName = models.loadedName || models.current || modelFallback || '';
    const rawRuns = [];

    try {
        for (const scenario of selectedScenarios) {
            for (let r = 1; r <= runs; r++) {
                const result = await runSingleScenario({
                    base,
                    relay,
                    scenario,
                    runIndex: r,
                    modelName,
                    tokensOverride,
                    onBuilt,
                });
                rawRuns.push(result);
            }
        }
    } finally {
        const healthEnd = await (await fetch(`${relay}/health`)).json();
        assert.equal(healthEnd.triesInMemory, 0, 'Every Throwaway Try must be discarded cleanly');
    }

    return summarizeResults(rawRuns, {
        mode,
        model: modelName || 'unknown',
        runs,
    });
}

async function runEval({
    port = 8000,
    runs = 1,
    scenario = 'all',
    tokens = 0,
    mock = false,
} = {}) {
    const selectedScenarios = resolveScenarios(scenario);
    const runCount = Math.max(1, Math.floor(Number(runs) || 1));
    const tokensOverride = Math.max(0, Math.floor(Number(tokens) || 0));

    if (!mock) {
        return runAgainstServer({
            base: `http://127.0.0.1:${port}`,
            selectedScenarios,
            runs: runCount,
            tokensOverride,
            mode: 'live',
            modelFallback: '',
        });
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-story-eval-mock-'));
    const pwFile = path.join(tmp, '.kcpp-pw');
    fs.writeFileSync(pwFile, 'eval-mock-pw\n', { mode: 0o600 });

    const queue = [];
    for (const sc of selectedScenarios) {
        for (let r = 1; r <= runCount; r++) queue.push(sc);
    }
    const builtByScenario = new Map();
    let idx = 0;

    const fakeKcpp = await startFakeKobold({
        model: 'koboldcpp/eval-mock-gemma4',
        streamChunks: (_turnNum, body) => {
            const sc = queue[idx++] || selectedScenarios[0];
            const prompt = String(body?.prompt || '');
            if (typeof sc.verifyPrompt === 'function') {
                sc.verifyPrompt(prompt, builtByScenario.get(sc.id));
            }
            return sc.mockReply;
        },
    });
    const origInfo = console.info;
    let srv;
    try {
        console.info = () => {};
        srv = await createDepartServer({
            port: 0,
            dataRoot: tmp,
            kcppPort: fakeKcpp.port,
            adminPasswordFile: pwFile,
            disableTidy: true,
            log: () => {},
            relayLog: () => {},
        });
    } finally {
        console.info = origInfo;
    }
    const mockPort = await srv.listen();

    try {
        const base = `http://127.0.0.1:${mockPort}`;
        await jpost(`${base}/api/characters/create`, { name: 'Depart Narrator', description: 'Narrator.' });
        const report = await runAgainstServer({
            base,
            selectedScenarios,
            runs: runCount,
            tokensOverride,
            mode: 'mock',
            modelFallback: 'eval-mock-gemma4',
            onBuilt: (sc, built) => builtByScenario.set(sc.id, built),
        });
        assert.equal(srv.getRelay().memory.all().length, 0, 'Mock server must have 0 Tries in memory after eval');
        return report;
    } finally {
        await srv.close();
        await fakeKcpp.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

function padRight(str, width) {
    const s = String(str);
    return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function padLeft(str, width) {
    const s = String(str);
    return s.length >= width ? s : ' '.repeat(width - s.length) + s;
}

function fmtSigned(n, suffix = '') {
    if (n === null || n === undefined || Number.isNaN(n)) return '-';
    return `${n > 0 ? '+' : ''}${n}${suffix}`;
}

function formatReportTable(report) {
    const lines = [];
    lines.push(`Depart Story Quality Eval (${report.mode})`);
    lines.push(`Model: ${report.model} | Runs: ${report.runsPerScenario} | Composite: ${report.compositeScore}/100 [${report.status.toUpperCase()}]`);
    lines.push('');

    const wId = Math.max(23, ...report.scenarios.map(s => s.id.length));
    const sep = `${'-'.repeat(wId + 1)}+-------+--------+-------+---------+----------+--------------------------------`;
    lines.push(`${padRight('Scenario', wId)} | Score | Status | Words | TTFT ms | Total ms | Notes`);
    lines.push(sep);
    for (const s of report.scenarios) {
        const note = s.notes.length ? s.notes.join('; ') : 'ok';
        lines.push(
            `${padRight(s.id, wId)} | ${padLeft(s.score, 5)} | ${padRight(s.status.toUpperCase(), 6)} | ${padLeft(s.wordCount, 5)} | ${padLeft(s.ttftMs, 7)} | ${padLeft(s.totalMs, 8)} | ${note}`,
        );
    }
    lines.push(sep);
    const avgWords = Math.round(avg(report.scenarios.map(s => s.wordCount)));
    const summaryNote = `${report.counts.pass} pass, ${report.counts.warn} warn, ${report.counts.fail} fail`;
    lines.push(
        `${padRight('OVERALL', wId)} | ${padLeft(report.compositeScore, 5)} | ${padRight(report.status.toUpperCase(), 6)} | ${padLeft(avgWords, 5)} | ${padLeft(report.avgTtftMs, 7)} | ${padLeft(report.avgTotalMs, 8)} | ${summaryNote}`,
    );
    return lines.join('\n');
}

function formatComparisonTable(comparison, baselinePath) {
    const lines = [];
    lines.push('');
    lines.push(`A/B Comparison vs ${baselinePath}`);
    lines.push(`Baseline: ${comparison.baselineModel} (${comparison.baselineScore}/100) -> Current: ${comparison.currentModel} (${comparison.currentScore}/100) [delta: ${fmtSigned(comparison.scoreDelta)}]`);
    lines.push('');

    const wId = Math.max(23, ...comparison.scenarios.map(s => s.id.length));
    const sep = `${'-'.repeat(wId + 1)}+------+------+-------+---------+----------+----------+-----------`;
    lines.push(`${padRight('Scenario', wId)} | Base | Curr | Delta | Words d | TTFT d   | Total d  | Verdict`);
    lines.push(sep);
    for (const s of comparison.scenarios) {
        lines.push(
            `${padRight(s.id, wId)} | ${padLeft(s.baselineScore ?? '-', 4)} | ${padLeft(s.currentScore ?? '-', 4)} | ${padLeft(fmtSigned(s.scoreDelta), 5)} | ${padLeft(fmtSigned(s.wordDelta), 7)} | ${padLeft(fmtSigned(s.ttftDeltaMs, 'ms'), 8)} | ${padLeft(fmtSigned(s.totalDeltaMs, 'ms'), 8)} | ${s.verdict}`,
        );
    }
    lines.push(sep);
    const overallVerdict = comparison.scoreDelta > 0 ? 'improved' : (comparison.scoreDelta < 0 ? 'regressed' : 'unchanged');
    lines.push(
        `${padRight('OVERALL', wId)} | ${padLeft(comparison.baselineScore, 4)} | ${padLeft(comparison.currentScore, 4)} | ${padLeft(fmtSigned(comparison.scoreDelta), 5)} | ${padLeft('-', 7)} | ${padLeft(fmtSigned(comparison.ttftDeltaMs, 'ms'), 8)} | ${padLeft(fmtSigned(comparison.totalDeltaMs, 'ms'), 8)} | ${overallVerdict}`,
    );
    return lines.join('\n');
}

function printHelp() {
    console.log([
        'Depart Local Live Story Quality Eval Harness',
        '',
        'Usage:',
        '  npm run test:eval -- [options]',
        '  node tests/story_eval.mjs [options]',
        '',
        'Options:',
        '  --port <N>               Depart server port (default: 8000)',
        '  --runs <N>               Runs per scenario to average (default: 1)',
        '  --scenario <id|all>      Single ID, comma-separated IDs, or "all" (default: all)',
        '  --tokens <N>             Override maxTokens for all scenarios (default: per scenario)',
        '  --mock                   Offline self-test with in-process fake KoboldCpp (0 GPU)',
        '  --json                   Emit structured JSON report to stdout',
        '  --save <path>            Write structured JSON report to file',
        '  --compare <baseline.json> Print A/B delta table against a saved baseline report',
        '  --help                   Show this help message',
        '',
        `Scenarios: ${SCENARIOS.map(s => s.id).join(', ')}`,
    ].join('\n'));
}

function parseCliArgs(argv) {
    const out = {
        port: 8000,
        runs: 1,
        scenario: 'all',
        tokens: 0,
        mock: false,
        json: false,
        save: '',
        compare: '',
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') out.help = true;
        else if (a === '--mock') out.mock = true;
        else if (a === '--json') out.json = true;
        else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]) || 8000;
        else if (a === '--runs' && argv[i + 1]) out.runs = Math.max(1, Number(argv[++i]) || 1);
        else if (a === '--scenario' && argv[i + 1]) out.scenario = argv[++i];
        else if (a === '--tokens' && argv[i + 1]) out.tokens = Math.max(16, Number(argv[++i]) || 0);
        else if (a === '--save' && argv[i + 1]) out.save = argv[++i];
        else if (a === '--compare' && argv[i + 1]) out.compare = argv[++i];
        else throw new Error(`Unknown or incomplete option: ${a}`);
    }
    return out;
}

async function main() {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }

    const report = await runEval({
        port: opts.port,
        runs: opts.runs,
        scenario: opts.scenario,
        tokens: opts.tokens,
        mock: opts.mock,
    });

    let comparison = null;
    if (opts.compare) {
        const baseline = JSON.parse(fs.readFileSync(opts.compare, 'utf8'));
        comparison = compareReports(baseline, report);
    }

    if (opts.save) {
        fs.mkdirSync(path.dirname(path.resolve(opts.save)), { recursive: true });
        fs.writeFileSync(opts.save, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    if (opts.json) {
        const payload = comparison ? { ...report, comparison } : report;
        console.log(JSON.stringify(payload, null, 2));
        return;
    }

    console.log(formatReportTable(report));
    if (comparison) {
        console.log(formatComparisonTable(comparison, opts.compare));
    }
    if (opts.save) {
        console.log(`\nSaved JSON report to ${opts.save}`);
    }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    main().catch((err) => {
        console.error(`ERROR: ${err?.message || err}`);
        process.exit(1);
    });
}

export { SCENARIOS, scoreScenario, summarizeResults, compareReports, runEval };
