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
    assert.match(res.worldInfoBefore, /hearthstone/);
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
