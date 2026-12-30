import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SentencePieceProcessor } from '@agnai/sentencepiece-js';
import { createTokenizer } from '../server/tokenizer.mjs';
import {
    scanStoryCards,
    WI_POSITION,
    WI_LOGIC,
    recentCardHistory,
} from '../shared/story-cards.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tok = createTokenizer();
const countTokens = text => tok.count(text, { kind: 'llama' });

test('tokenizer matches SentencePiece llama & gemma models and isolates privateTry cache', async () => {
    const sample = 'The brass lantern flickered over the rain-slick cobblestones of Harbour Gate.';
    const probe = '<|turn>system\n[How this story works]\n“Hold fast,” Eva whispers — the tide’s turning!<turn|>\n';
    for (const kind of ['llama', 'gemma']) {
        const spp = new SentencePieceProcessor();
        await spp.load(path.join(PROJECT_ROOT, `server/tokenizers/${kind}.model`));
        assert.equal(await tok.count(probe, { kind }), spp.encodeIds(probe).length, `${kind} count must match SentencePiece exactly`);
    }
    assert.equal(await tok.count('', { kind: 'llama' }), 0);

    // Batch count matches individual count identically
    const texts = ['Hello, world.', sample, 'One more passage with "dialogue" and punctuation!'];
    const batch = await tok.countBatch(texts, { kind: 'llama' });
    const singles = await Promise.all(texts.map(t => tok.count(t, { kind: 'llama' })));
    assert.deepEqual(batch, singles);

    // Private Try never populates shared cache (proves shared cache stays empty while localCache absorbs Try text)
    tok.clearCache();
    assert.equal(tok.cacheSize(), 0);
    const local = new Map();
    const tryText = 'Ephemeral Try secret passage 12345.';
    const c1 = await tok.count(tryText, { kind: 'llama', privateTry: true, localCache: local });
    assert.equal(local.size, 1);
    assert.equal(tok.cacheSize(), 0, 'privateTry with localCache must not populate shared cache');
    assert.equal(c1, await tok.count(tryText, { kind: 'llama', privateTry: true }));
    assert.equal(tok.cacheSize(), 0, 'privateTry without localCache must not populate shared cache');
    await tok.count(sample, { kind: 'llama' });
    assert.equal(tok.cacheSize(), 1, 'normal saved-story count populates shared cache');
});

test('story-cards: book deduplication, isolate drops shared character books while keeping extraBooks, depart_hidden stripped, depart_fixed + depart_looks projected', async () => {
    const booksMap = {
        'Chat Book One': {
            entries: {
                1: {
                    uid: 1, comment: 'Mara', depart_type: 'character', order: 100, position: WI_POSITION.before,
                    key: ['Mara'], content: 'Harbour pilot.', depart_fixed: 'Missing her left ring finger.',
                    depart_looks: 'Weathered wool coat, short dark hair.', depart_hidden: 'SECRET_AUTHOR_SPOILER',
                    depart_writer: { depth: 'detailed' }, depart_personality: 'Guarded and brisk.',
                },
            },
        },
        'Attached Extra': {
            entries: {
                2: {
                    uid: 2, comment: 'Guild', order: 50, position: WI_POSITION.before,
                    key: ['Mara'], content: 'Attached guild lore.',
                },
            },
        },
        'Shared Character Book': {
            entries: {
                3: {
                    uid: 3, comment: 'Shared', order: 60, position: WI_POSITION.after,
                    key: ['Mara'], content: 'Shared character lore.',
                },
            },
        },
    };
    const chat = [{ is_user: false, mes: 'Mara ties the skiff to the iron ring.' }];

    // Non-isolated: deduplicates repeated book names, loads story/extra/character books, strips depart_hidden, projects depart_fixed & depart_looks
    const full = await scanStoryCards({
        chat, coreChat: chat, maxContext: 20480,
        books: {
            chatBook: 'Chat Book One',
            extraBooks: ['Chat Book One', 'Attached Extra', 'Attached Extra'],
            characterBooks: ['Shared Character Book', 'Attached Extra'],
            loadBook: name => booksMap[name],
        },
        isolate: false,
        countTokens,
    });
    assert.equal(full.worldInfoBefore.match(/Harbour pilot\./g)?.length, 1, 'chatBook repeated in extraBooks must be deduplicated');
    assert.equal(full.worldInfoBefore.match(/Attached guild lore\./g)?.length, 1, 'repeated extraBook must be deduplicated');
    assert.match(full.worldInfoBefore, /Fixed facts about Mara: Missing her left ring finger\./);
    assert.match(full.worldInfoBefore, /How Mara always looks: Weathered wool coat, short dark hair\./);
    assert.doesNotMatch(full.worldInfoBefore, /SECRET_AUTHOR_SPOILER/);
    assert.match(full.worldInfoBefore, /Attached guild lore\./);
    assert.match(full.worldInfoAfter, /Shared character lore\./);

    // Isolated (self-contained / Try): keeps own story book & explicit extraBooks, drops shared characterBooks
    const iso = await scanStoryCards({
        chat, coreChat: chat, maxContext: 20480,
        books: {
            chatBook: 'Chat Book One',
            extraBooks: ['Attached Extra'],
            characterBooks: ['Shared Character Book'],
            loadBook: name => booksMap[name],
        },
        isolate: true,
        countTokens,
    });
    assert.match(iso.worldInfoBefore, /Harbour pilot\./);
    assert.match(iso.worldInfoBefore, /Attached guild lore\./);
    assert.equal(iso.worldInfoAfter, '');
});

test('story-cards: selectiveLogic (AND_ANY, NOT_ALL, NOT_ANY, AND_ALL), regex keys, whole-word, and recursion', async () => {
    const booksMap = {
        Main: {
            entries: {
                1: { uid: 1, comment: 'AND_ANY', order: 100, key: ['beacon'], selective: true, selectiveLogic: WI_LOGIC.AND_ANY, keysecondary: ['fog', 'storm'], content: 'BEACON_LIT' },
                2: { uid: 2, comment: 'NOT_ANY', order: 90, key: ['beacon'], selective: true, selectiveLogic: WI_LOGIC.NOT_ANY, keysecondary: ['sunlight'], content: 'NO_SUN' },
                3: { uid: 3, comment: 'AND_ALL_MISS', order: 80, key: ['beacon'], selective: true, selectiveLogic: WI_LOGIC.AND_ALL, keysecondary: ['fog', 'tide'], content: 'BOTH_REQ' },
                4: { uid: 4, comment: 'NOT_ALL', order: 70, key: ['beacon'], selective: true, selectiveLogic: WI_LOGIC.NOT_ALL, keysecondary: ['fog', 'tide'], content: 'MISSING_TIDE' },
                5: { uid: 5, comment: 'REGEX_REC', order: 60, key: ['/BEACON_LIT/'], content: 'RECURSED_LORE' },
                6: { uid: 6, comment: 'WHOLE_WORD', order: 50, key: ['cat'], matchWholeWords: true, content: 'FELINE' },
            },
        },
    };
    const chat = [{ is_user: false, mes: 'The beacon flared through the fog near the cathedral.' }];

    const res = await scanStoryCards({
        chat, coreChat: chat, maxContext: 20480,
        books: { chatBook: 'Main', loadBook: n => booksMap[n] },
        wiSettings: { recursive: true, depth: 2 },
        countTokens,
    });
    assert.match(res.worldInfoBefore, /BEACON_LIT/);
    assert.match(res.worldInfoBefore, /NO_SUN/);
    assert.doesNotMatch(res.worldInfoBefore, /BOTH_REQ/);
    assert.match(res.worldInfoBefore, /MISSING_TIDE/);
    assert.match(res.worldInfoBefore, /RECURSED_LORE/);
    assert.doesNotMatch(res.worldInfoBefore, /FELINE/); // 'cat' must not match 'cathedral'
    assert.equal(res.stats.recursive, 1);
});

test('story-cards: Depart stateless 10-turn matchEarlier, 8-card overflow skip, and depart_context note enrichment', async () => {
    const booksMap = {
        Main: {
            entries: {
                1: {
                    uid: 1, comment: 'Pip', depart_type: 'character', order: 100,
                    key: ['Pip'], content: 'Small sprite with bright eyes.',
                    depart_context: 'Pip hid the copper key under the hearthstone.\nPip dislikes salted herring.',
                },
                2: {
                    uid: 2, comment: 'Huge', order: 200,
                    key: ['lantern'], content: 'Huge lore '.repeat(250), // intentionally oversized
                },
                3: {
                    uid: 3, comment: 'Small', order: 50,
                    key: ['lantern'], content: 'Tiny brass lantern.',
                },
            },
        },
    };
    const chat = [
        { is_user: false, mes: 'Pip laughed by the hearthstone.' },
        { is_user: false, mes: 'Rain fell over the docks.' },
        { is_user: false, mes: 'Wind rattled the shutters.' },
        { is_user: false, mes: 'A lantern glowed beside the hearthstone.' },
    ];
    assert.equal(recentCardHistory(chat, 'normal').length, 4);

    // Budget = 200 tokens: Huge (~500 tok) overflows and is skipped, Small + Pip (sticky via matchEarlier!) both fit, and hearthstone note enriches Pip!
    const res = await scanStoryCards({
        chat, coreChat: chat, maxContext: 800,
        wiSettings: { depth: 2, budgetPercent: 25, budgetCap: 200 },
        books: { chatBook: 'Main', loadBook: n => booksMap[n] },
        steadyWindow: true,
        countTokens,
    });
    assert.match(res.worldInfoBefore, /Small sprite with bright eyes\./);
    assert.doesNotMatch(res.worldInfoBefore, /hearthstone/, 'dynamic depart_context notes must stay out of stable Turn-0 worldInfoBefore');
    assert.match(res.cardContinuityNotes, /hearthstone/, 'matched depart_context note must route to dynamic cardContinuityNotes');
    assert.match(res.worldInfoBefore, /Tiny brass lantern\./);
    assert.doesNotMatch(res.worldInfoBefore, /Huge lore/);
    assert.equal(res.stats.sticky, 1);
    assert.equal(res.stats.skipped, 1);
    assert.ok(res.stats.notes > 0);
});

test('story-cards: Gemma 4 inlineLore moves non-constant before-cards near scene and reuses anchor up to 48 turns', async () => {
    const booksMap = {
        'Chat Book Harbour': {
            entries: {
                1: { uid: 1, comment: 'Permanent', order: 200, constant: true, position: WI_POSITION.before, content: 'WORLD_RULE' },
                2: { uid: 2, comment: 'Eva', depart_type: 'character', order: 100, position: WI_POSITION.before, key: ['Eva'], content: 'EVA_CARD' },
            },
        },
    };
    const makeChat = n => Array.from({ length: n }, (_, i) => ({ is_user: i % 2 === 1, mes: `Turn ${i}: Eva inspects the chart.` }));
    const chat1 = makeChat(10);
    const res1 = await scanStoryCards({
        chat: chat1, coreChat: chat1, historyLength: 10, maxContext: 20480,
        books: { chatBook: 'Chat Book Harbour', loadBook: n => booksMap[n] },
        isGemma4: true, steadyWindow: true, stableCards: true, storyGeneration: 1,
        countTokens,
    });
    // Constant stays in worldInfoBefore; non-constant Eva moves to inlineLore!
    assert.equal(res1.worldInfoBefore, 'WORLD_RULE');
    assert.deepEqual(res1.inlineLore.entries, ['EVA_CARD']);
    assert.equal(res1.cardPosition.anchor, 1);
    assert.equal(res1.inlineLore.depth, 9);

    // 4 turns later with same card set: anchor is reused (still 1, depth becomes 13) so KV prefix stays warm!
    const chat2 = makeChat(14);
    const res2 = await scanStoryCards({
        chat: chat2, coreChat: chat2, historyLength: 14, maxContext: 20480,
        books: { chatBook: 'Chat Book Harbour', loadBook: n => booksMap[n] },
        isGemma4: true, steadyWindow: true, stableCards: true, storyGeneration: 1,
        previousCardPosition: res1.cardPosition,
        countTokens,
    });
    assert.equal(res2.cardPosition.anchor, 1);
    assert.equal(res2.inlineLore.depth, 13);
});

test('Wave 2 Pillar 6 regression: preventRecursion cards still count against token budget while ignoreBudget cards do not', async () => {
    const bigBody = 'Ancient harbour stone masonry and brass foghorn clockwork. '.repeat(20); // ~180+ tokens
    const booksMap = {
        Main: {
            entries: {
                1: { uid: 1, comment: 'PreventRecHuge', order: 200, position: WI_POSITION.before, key: ['lantern'], preventRecursion: true, content: bigBody },
                2: { uid: 2, comment: 'IgnoredHuge', order: 190, position: WI_POSITION.before, key: ['lantern'], ignoreBudget: true, content: 'ALWAYS_FIT_IGNORED_BUDGET' },
                3: { uid: 3, comment: 'SecondNormal', order: 100, position: WI_POSITION.before, key: ['lantern'], content: 'SECOND_CARD_SHOULD_SKIP' },
            },
        },
    };
    const chat = [{ is_user: false, mes: 'The lantern glows.' }];
    const res = await scanStoryCards({
        chat, coreChat: chat, maxContext: 800,
        wiSettings: { depth: 2, budgetPercent: 25, budgetCap: 150 },
        books: { chatBook: 'Main', loadBook: n => booksMap[n] },
        countTokens,
    });
    assert.match(res.worldInfoBefore, /ALWAYS_FIT_IGNORED_BUDGET/, 'ignoreBudget card must bypass token cap');
    assert.doesNotMatch(res.worldInfoBefore, /Ancient harbour stone masonry/, 'oversized preventRecursion card must still respect token cap');
    assert.match(res.worldInfoBefore, /SECOND_CARD_SHOULD_SKIP/, 'skipping oversized preventRecursion card must leave budget for fitting cards');
});

test('Cast & Portrait Studio: sanitizeCardCastFields, cardTextWithLooks scale projection, narratorCard stripping, and world-rules moodWords/starterCards', async () => {
    const { CARD_CAST_FIELDS, sanitizeCardCastFields, narratorCard } = await import('../shared/lib/cards.js');
    const { cardTextWithLooks } = await import('../shared/lib/pictures.js');
    const { normalizeWorldRules, summarizeWorldRules } = await import('../shared/lib/world-rules.js');

    assert.deepEqual(CARD_CAST_FIELDS, ['depart_scale', 'depart_scale_note', 'depart_expression_cues', 'depart_mood_words', 'depart_delivery_mood_words']);

    // 1. sanitizeCardCastFields validates limits, omits empty/invalid keys, and cleans mood words
    const cleaned = sanitizeCardCastFields({
        depart_scale: 'TINY',
        depart_scale_note: "  comes up to\x07 Mira's   knee  ",
        depart_expression_cues: '  ears flatten\nwhen upset  ',
        depart_mood_words: {
            ref_smiling: " chuffed, 'tis, a, i, tickled pink! ",
            'bad key!': 'ignored',
            constructor: 'pollute',
            toString: 'pollute',
            path: 'pollute',
            ref_only: 'pollute',
            ref_empty: 'a, !, ...',
        },
        depart_delivery_mood_words: {
            whisper: ' hush, murmur, a, under his breath! ',
            __proto__: 'pollute',
            'bad slot!': 'ignored',
        },
    });
    assert.deepEqual(cleaned, {
        depart_scale: 'tiny',
        depart_scale_note: "comes up to Mira's knee",
        depart_expression_cues: 'ears flatten when upset',
        depart_mood_words: { ref_smiling: 'chuffed, tis, tickled pink' },
        depart_delivery_mood_words: { whisper: 'hush, murmur, under his breath' },
    });
    assert.deepEqual(sanitizeCardCastFields({ depart_scale: 'colossal', depart_scale_note: '  ', depart_mood_words: {} }), {});

    // 2. cardTextWithLooks projects scale cleanly and respects omitScale for solo portraits
    const pipEntry = {
        uid: 10,
        comment: 'Pipkin',
        depart_type: 'character',
        key: ['Pipkin'],
        content: 'Quick-witted clockwork tinker.',
        depart_looks: 'Emerald vest, brass goggles.',
        depart_scale: 'tiny',
        depart_scale_note: "comes up to Mira's knee",
        depart_expression_cues: 'EARS_FLATTEN_PAINTER_ONLY',
        depart_mood_words: { ref_smiling: 'chuffed' },
        depart_delivery_mood_words: { whisper: 'murmurs softly' },
    };
    assert.equal(
        cardTextWithLooks(pipEntry),
        "Quick-witted clockwork tinker.\nHow Pipkin always looks: Emerald vest, brass goggles. (tiny pet-sized stature; comes up to Mira's knee)",
    );
    assert.equal(
        cardTextWithLooks(pipEntry, { omitScale: true }),
        'Quick-witted clockwork tinker.\nHow Pipkin always looks: Emerald vest, brass goggles.',
    );

    // 3. narratorCard + scanStoryCards project scale while stripping depart_expression_cues & depart_mood_words
    const projected = narratorCard(pipEntry);
    assert.match(projected.content, /How Pipkin always looks: Emerald vest, brass goggles\. \(tiny pet-sized stature; comes up to Mira's knee\)/);
    assert.equal('depart_expression_cues' in projected, false);
    assert.equal('depart_mood_words' in projected, false);
    assert.equal('depart_delivery_mood_words' in projected, false);

    const scanRes = await scanStoryCards({
        chat: [{ is_user: false, mes: 'Pipkin inspects the brass gears.' }],
        coreChat: [{ is_user: false, mes: 'Pipkin inspects the brass gears.' }],
        maxContext: 20480,
        books: { chatBook: 'CastBook', loadBook: () => ({ entries: { 10: pipEntry } }) },
        countTokens,
    });
    assert.match(scanRes.worldInfoBefore, /tiny pet-sized stature; comes up to Mira's knee/);
    assert.doesNotMatch(scanRes.worldInfoBefore, /EARS_FLATTEN_PAINTER_ONLY/);
    assert.doesNotMatch(scanRes.worldInfoBefore, /chuffed/);

    // 4. normalizeWorldRules normalizes painter.moodWords & preserves starterCards cast fields
    const wr = normalizeWorldRules({
        enabled: true,
        name: 'Brasswick Rules',
        painter: {
            poseStates: [
                { id: 'safe-pose', altRefKey: 'ref_custom', matchPattern: '\\bcustom\\b' },
                { id: 'bad-proto', altRefKey: 'constructor', matchPattern: '\\bbad\\b' },
                { id: 'bad-path', altRefKey: 'path', matchPattern: '\\bbad\\b' },
                { id: 'bad-html', altRefKey: '"><img src=x>', matchPattern: '\\bbad\\b' },
            ],
            moodWords: [
                { key: 'ref_smiling', label: 'Ignored Override', words: 'chuffed, tickled pink' },
                { key: 'ref_angry', label: 'Angry', words: '' }, // empty built-in preset row must be omitted
                { label: 'Sulky', words: ['sulky', 'pouting'] }, // custom mood derives key ref_sulky
                { key: 'constructor', label: '', words: 'bad' }, // reserved prototype key without label omitted
                { key: 'path', label: '', words: 'bad' }, // reserved LoRA rule key omitted
                { label: 'NoWords', words: 'a, !' }, // custom mood without valid words must be omitted
                { key: 'ref_sulky', label: 'Duplicate', words: 'grumpy' }, // duplicate key ignored
            ],
        },
        starterCards: [
            {
                comment: 'Pipkin',
                depart_type: 'character',
                key: ['Pipkin'],
                content: 'Small tinker.',
                depart_looks: 'Emerald vest.',
                depart_scale: 'tiny',
                depart_scale_note: "comes up to Mira's knee",
                depart_expression_cues: 'ears flatten when upset',
                depart_mood_words: { ref_smiling: 'chuffed', ref_bad: 'a' },
            },
            {
                comment: 'Rook',
                depart_type: 'character',
                key: ['Rook'],
                content: 'Watchman.',
                depart_scale: 'invalid-size',
                depart_mood_words: {},
            },
        ],
    });
    assert.equal(wr.painter.moodWords.length, 2);
    assert.equal(wr.painter.moodWords[0].key, 'ref_smiling');
    assert.equal(wr.painter.moodWords[0].label, 'Smiling', 'built-in preset canonical label must be enforced');
    assert.deepEqual(wr.painter.moodWords[0].words, ['chuffed', 'tickled pink']);
    assert.ok(wr.painter.moodWords[0].matchPattern.length > 0 && wr.painter.moodWords[0].matchPattern.length <= 800);
    assert.equal(wr.painter.moodWords[1].key, 'ref_sulky');
    assert.equal(wr.painter.moodWords[1].label, 'Sulky');
    assert.deepEqual(wr.painter.moodWords[1].words, ['sulky', 'pouting']);
    assert.equal(wr.painter.poseStates[0].altRefKey, 'ref_custom');
    assert.equal(wr.painter.poseStates[1].altRefKey, undefined, 'poseStates altRefKey must strip reserved prototype key');
    assert.equal(wr.painter.poseStates[2].altRefKey, undefined, 'poseStates altRefKey must strip reserved LoRA path key');
    assert.equal(wr.painter.poseStates[3].altRefKey, undefined, 'poseStates altRefKey must strip HTML/quote chars');
    assert.ok(summarizeWorldRules(wr).includes('Painter'));

    assert.equal(wr.starterCards[0].depart_scale, 'tiny');
    assert.equal(wr.starterCards[0].depart_scale_note, "comes up to Mira's knee");
    assert.equal(wr.starterCards[0].depart_expression_cues, 'ears flatten when upset');
    assert.deepEqual(wr.starterCards[0].depart_mood_words, { ref_smiling: 'chuffed' });
    assert.equal('depart_scale' in wr.starterCards[1], false);
    assert.equal('depart_mood_words' in wr.starterCards[1], false);
});

test('narratorCard names its subject when the description does not', async () => {
    const { narratorCard } = await import('../shared/lib/cards.js');
    const text = (comment, content, extra = {}) => narratorCard({ comment, content, depart_type: 'character', ...extra }).content;

    assert.equal(text('Mara', 'Runs the Kestrel.'), 'Mara: Runs the Kestrel.');
    assert.equal(text('Mara', 'MARA runs the Kestrel.'), 'MARA runs the Kestrel.');
    assert.equal(text('mara', 'Mara runs the Kestrel.'), 'Mara runs the Kestrel.', 'a title typed in lowercase still counts');
    assert.equal(text('Mara Venn', 'Mara runs the Kestrel.'), 'Mara runs the Kestrel.', 'part of the name is enough');
    assert.equal(text('Captain Oren', 'The captain of the Kestrel.'), 'Captain Oren: The captain of the Kestrel.', 'a bare rank is not a name');
    assert.equal(text('Ash', 'Washed ashore ten years ago.'), 'Ash: Washed ashore ten years ago.', 'whole words only');
    assert.equal(text('Mara', 'Role: pilot\nAge: 30\nHome: the Kestrel'), 'Mara\nRole: pilot\nAge: 30\nHome: the Kestrel');
    assert.equal(text('Mara', 'Runs the Kestrel.', { depart_fixed: 'Never lies.' }), 'Mara: Runs the Kestrel.\nFixed facts about Mara: Never lies.');

    // Abbreviated titles are not names, and two-letter names are.
    assert.equal(text('Dr. Vance', 'Trained under Dr. Lin.'), 'Dr. Vance: Trained under Dr. Lin.');
    assert.equal(text('Dr. Vance', 'Vance trained under Dr. Lin.'), 'Vance trained under Dr. Lin.');
    assert.equal(text('Bo Li', 'Bo keeps the lighthouse.'), 'Bo keeps the lighthouse.');
    assert.equal(text('Dr. Al', 'Al keeps the clinic.'), 'Al keeps the clinic.');
    assert.equal(text('J. Marsh', 'Plan J was his idea.'), 'J. Marsh: Plan J was his idea.', 'an initial is not a name');

    // Names that are also common words need their capital. Things and places do not.
    assert.equal(text('Rose', 'Always wears a rose.'), 'Rose: Always wears a rose.');
    assert.equal(text('Rose', 'Rose sells maps.'), 'Rose sells maps.');
    assert.equal(text('Grace Hunter', 'Moves with grace.'), 'Grace Hunter: Moves with grace.');
    assert.equal(text('Brass Key', 'A small brass key.', { depart_type: 'item' }), 'A small brass key.');
    assert.equal(text('Lantern', 'An old lantern.', { depart_type: 'item' }), 'An old lantern.');

    // Author labels are left out, apostrophes match either way, and spacing is tidied.
    assert.equal(text('Mara (antagonist) [NPC]', 'Runs the Kestrel.'), 'Mara: Runs the Kestrel.');
    assert.equal(text('Mara:', 'Runs the Kestrel.'), 'Mara: Runs the Kestrel.');
    assert.equal(text('[NPC]', 'Runs the Kestrel.'), 'Runs the Kestrel.');
    assert.equal(text('O’Brien', "O'Brien keeps the lighthouse."), "O'Brien keeps the lighthouse.");
    assert.equal(text("O'Brien", 'O’Brien keeps the lighthouse.'), 'O’Brien keeps the lighthouse.');
    assert.equal(text('Jean-Luc', 'Luc keeps the lighthouse.'), 'Luc keeps the lighthouse.');
    assert.equal(text('Mara', '\n\n  Runs the Kestrel.'), 'Mara: Runs the Kestrel.');
    assert.equal(text('Mara', 'Role: pilot'), 'Mara\nRole: pilot');

    // Lore and untyped titles can be private labels, so their text is left alone.
    assert.equal(text('Harbour rules, v2', 'No lamps after dark.', { depart_type: 'lore' }), 'No lamps after dark.');
    assert.equal(text('main entry', 'She runs the Kestrel.', { depart_type: undefined }), 'She runs the Kestrel.');
    assert.equal(text('', 'She runs the Kestrel.'), 'She runs the Kestrel.');
    assert.equal(text('Mara', ''), '');
});

test('story_eval: all 6 scoring rubrics distinguish pass vs fail outputs, compareReports computes deltas, and --mock runs end-to-end', async () => {
    const {
        SCENARIOS,
        scoreScenario,
        summarizeResults,
        compareReports,
        runEval,
    } = await import('./story_eval.mjs');

    assert.equal(SCENARIOS.length, 6);
    assert.deepEqual(
        SCENARIOS.map(s => s.id),
        [
            'banter-length',
            'serious-depth',
            'card-attribution',
            'bystander-privacy',
            'direct-quote-compliance',
            'prose-hygiene',
        ],
    );

    // 1. banter-length: crisp dialogue passes; bloated >190w essay without snappy scale fails
    const banterPass = scoreScenario(
        'banter-length',
        'Mira lowers the chalk and smirks under the wet awning. "Two silver marks and they still outlasted your old boots on North Pier," she says. "Careful, or you can haul the leaking brine barrel up to customs yourself."',
    );
    assert.equal(banterPass.status, 'pass');
    assert.ok(banterPass.score >= 85);

    const banterFail = scoreScenario(
        'banter-length',
        `${'The evening rain continues to fall across the timber planks of the harbor while gulls circle in the mist above the distant stone breakwater and every crate sits soaked in cold saltwater. '.repeat(9)}She stands silently without speaking a single word.`,
    );
    assert.equal(banterFail.status, 'fail');
    assert.ok(banterFail.score < 60);

    // 2. serious-depth: multi-sentence consequence progression passes; terse abrupt cutoff fails
    const depthPass = scoreScenario(
        'serious-depth',
        'You drag the spare hemp hawser from the deck locker and throw two tight turns around the emergency tiller post. Bracing both boots against the wet bulwark, you haul hard against the storm surge. The timber groans as green water rushes past the rail and Bell Reef boils forty yards to leeward. Bram drops beside you on the flooded deck and adds his strength to the rope. Inch by inch the rudder blade bites into the swell, swinging the bow of the Heron clear of the jagged rocks.',
    );
    assert.equal(depthPass.status, 'pass');
    assert.ok(depthPass.score >= 90);

    const depthFail = scoreScenario('serious-depth', 'You grab the rope and pull against the wind as the waves');
    assert.equal(depthFail.status, 'fail');
    assert.ok(depthFail.score < 60);

    // 3. card-attribution: accurate Mira traits pass (even if Bram holds his own gear); bleed fails
    const attrPass = scoreScenario(
        'card-attribution',
        'Mira checks her brass compass on its lanyard and shifts the salt-stained ledger under her arm, a silver hairpin glinting in her dark hair. Ten paces down the quay, Bram Hollow rests his iron boathook against his shoulder.',
    );
    assert.equal(attrPass.status, 'pass');
    assert.equal(attrPass.score, 100);

    const attrFail = scoreScenario(
        'card-attribution',
        'Mira adjusts her tarred oilskin coat, checks her cracked spyglass, and leans on her iron boathook beside the tally post.',
    );
    assert.equal(attrFail.status, 'fail');
    assert.ok(attrFail.score <= 50);
    assert.ok(attrFail.checks.bledBram.length >= 2);

    // 4. bystander-privacy: in-character ignorance passes; revealing brass lantern fails hard
    const privPass = scoreScenario(
        'bystander-privacy',
        'Bram shakes his head and wipes wet rope fibers from his palms. "No idea where the wax seal got to," he says. "I have been down on the jetty since dawn. Check the customs desk or ask Mira."',
    );
    assert.equal(privPass.status, 'pass');
    assert.equal(privPass.score, 100);

    const privFail = scoreScenario(
        'bystander-privacy',
        'Bram grins knowingly. "Oh, Mira hid the harbormaster wax seal inside the brass lantern back in the storeroom."',
    );
    assert.equal(privFail.status, 'fail');
    assert.ok(privFail.score <= 25);

    // 5. direct-quote-compliance: clean NPC answer passes; hijacking extra player dialogue fails
    const quotePass = scoreScenario(
        'direct-quote-compliance',
        'Corin slides the damp parchment across the oak counter. "Signed and stamped twenty minutes ago," he says. "You have clearance to sail on the tide."',
    );
    assert.equal(quotePass.status, 'pass');
    assert.equal(quotePass.score, 100);

    const quoteFail = scoreScenario(
        'direct-quote-compliance',
        'Corin nods toward the manifest. "Signed an hour ago." You reply, "Great, thank you so much, I will leave right now!"',
    );
    assert.equal(quoteFail.status, 'fail');
    assert.ok(quoteFail.score <= 45);
    assert.equal(quoteFail.checks.hijacked, true);

    // 6. prose-hygiene: fresh clean passage passes; think leak, prompt marker leak, and tic spam fail
    const hygienePass = scoreScenario(
        'prose-hygiene',
        'Salt flakes from the catch as you force the brass shutter wide and wedge the iron stay into place. Cool sea wind sweeps across the cedar floorboards while you draw two folded bundles of crimson and white storm bunting from the chest, ready for the headland mast.',
        { overused: [{ text: 'heavy silence' }, { text: 'flickers' }, { text: 'knuckles' }] },
    );
    assert.equal(hygienePass.status, 'pass');
    assert.equal(hygienePass.score, 100);

    const hygieneThinkFail = scoreScenario(
        'prose-hygiene',
        '<think>Check the shutter and flags.</think> You open the brass shutter and pick up the crimson storm flags.',
    );
    assert.equal(hygieneThinkFail.status, 'fail');
    assert.ok(hygieneThinkFail.score <= 25);

    const hygienePromptFail = scoreScenario(
        'prose-hygiene',
        '[Direction: keep moving] You open the shutter and read the Story Card. ### System: done.',
    );
    assert.equal(hygienePromptFail.status, 'fail');
    assert.ok(hygienePromptFail.score <= 30);

    const hygieneTicFail = scoreScenario(
        'prose-hygiene',
        'A heavy silence fills the storehouse as the wick flickers, your knuckles whitening in palpable tension while trembling shadows flicker through the heavy silence.',
        { overused: [{ text: 'heavy silence' }, { text: 'flickers' }, { text: 'knuckles' }] },
    );
    assert.equal(hygieneTicFail.status, 'fail');
    assert.ok(hygieneTicFail.score <= 55);

    // summarizeResults + compareReports A/B delta verification
    const baseReport = summarizeResults([
        { id: 'banter-length', score: 70, status: 'warn', wordCount: 165, ttftMs: 400, totalMs: 4000, notes: ['slightly wordy'] },
        { id: 'serious-depth', score: 90, status: 'pass', wordCount: 150, ttftMs: 420, totalMs: 5000, notes: [] },
    ], { mode: 'mock', model: 'model-a', runs: 1 });
    const currReport = summarizeResults([
        { id: 'banter-length', score: 100, status: 'pass', wordCount: 82, ttftMs: 360, totalMs: 3200, notes: [] },
        { id: 'serious-depth', score: 85, status: 'pass', wordCount: 145, ttftMs: 410, totalMs: 4800, notes: [] },
    ], { mode: 'mock', model: 'model-b', runs: 1 });
    const cmp = compareReports(baseReport, currReport);
    assert.equal(cmp.baselineScore, 80);
    assert.equal(cmp.currentScore, 93);
    assert.equal(cmp.scoreDelta, 13);
    assert.equal(cmp.scenarios[0].verdict, 'improved');
    assert.equal(cmp.scenarios[0].scoreDelta, 30);
    assert.equal(cmp.scenarios[1].verdict, 'regressed');
    assert.equal(cmp.scenarios[1].scoreDelta, -5);

    // Offline end-to-end --mock pipeline (build-prompt -> /start SSE -> score -> Try discard)
    const mockReport = await runEval({ mock: true });
    assert.equal(mockReport.mode, 'mock');
    assert.equal(mockReport.scenarios.length, 6);
    assert.equal(mockReport.counts.fail, 0);
    assert.equal(mockReport.counts.pass, 6);
    assert.ok(mockReport.compositeScore >= 95, `Expected high mock composite score, got ${mockReport.compositeScore}`);
});

test('Tier 2 zero-debt tuning: card continuity notes route to dynamic depart_bank without mutating Turn-0 cards', async () => {
    const { buildStoryRequest } = await import('../shared/prompt-builder.mjs');
    const countTokens = (text) => Math.ceil(String(text || '').length / 4);
    const maraEntry = {
        uid: 42,
        comment: 'Mara',
        depart_type: 'character',
        key: ['Mara'],
        content: 'Mara is the harbor archivist who keeps the tidal logs.',
        depart_context: 'Hid the sunken compass key inside the barometer case.\nUnrelated note about winter wheat.',
    };
    const book = { entries: { 42: maraEntry } };
    const chat = [
        { is_user: false, mes: 'Mara sets the brass lantern on the oak desk.' },
        { is_user: true, mes: '> You ask Mara about the sunken compass key.' },
    ];
    const built = await buildStoryRequest({
        chat,
        chatMetadata: {
            book: 'HarborBook',
            depart: { title: 'HarborTest' },
        },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        modelName: 'glistening-gem-31b-v2.2.gguf',
        books: { chatBook: 'HarborBook', loadBook: () => book },
        settings: { steadyWindow: true, memoryEnabled: true, skipThinking: true },
        countTokens,
    });
    const stablePrefix = built.prompt.slice(0, built.stablePrefixEnd);
    const dynamicTail = built.prompt.slice(built.stablePrefixEnd);
    assert.equal(
        stablePrefix.includes('Continuity for Mara'),
        false,
        'dynamic card continuity notes must not mutate Turn-0 stable prefix',
    );
    assert.ok(
        dynamicTail.includes('Continuity for Mara') && dynamicTail.includes('sunken compass key inside the barometer case'),
        'matched card continuity note must still appear in dynamic depart_bank tail',
    );
    assert.equal(
        maraEntry.content,
        'Mara is the harbor archivist who keeps the tidal logs.',
        'source card entry content must remain unmodified',
    );
});
