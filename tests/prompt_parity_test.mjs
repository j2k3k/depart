/**
 * Prompt Assembly & Model-Format Contract Tests.
 *
 * Verifies Depart's prompt assembler (`shared/prompt-builder.mjs` + `shared/story-cards.mjs`
 * + `server/tokenizer.mjs`) across Gemma 4, Qwen 3.6, Qwen 4, Llama 3, and Mistral:
 * prompt structure, Try isolation, pre-read prefix alignment, and backend driver payloads.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTokenizer } from '../server/tokenizer.mjs';
import {
    buildStoryRequest,
    buildRawRequest,
    buildPreReadRequest,
    DEFAULT_RULES,
    LENGTHS,
    QUICK_EXCHANGE,
    BRIEF_REPLY,
    BRIEF_WEIGHT,
    REPLY_TOKENS,
    BANK_HEADING,
    SAMPLER_PRESETS,
    FAITHFUL_SAMPLERS,
    WINDOW_PRESETS,
    STORY_BUFFER,
} from '../shared/prompt-builder.mjs';
import { WI_POSITION } from '../shared/story-cards.mjs';
import { buildDepartPromptBlocks, resolveSteadyWindow, injectInChatPrompts } from '../shared/prompt-format.mjs';
import { overusedPhrases } from '../shared/lib/text.js';
import { MEMORY_REPLY_TOKENS, parseMemoryOutput, readContinuity } from '../shared/lib/memory.js';

const tok = createTokenizer();
const countTokens = text => tok.count(text, { kind: 'llama' });

const SYNTHETIC_BOOK = {
    'Chat Book Harbour': {
        entries: {
            1: {
                uid: 1, comment: 'Harbour Law', order: 200, constant: true, position: WI_POSITION.before,
                content: 'No lantern may burn after the curfew bell.',
            },
            2: {
                uid: 2, comment: 'Eva', depart_type: 'character', order: 100, position: WI_POSITION.before,
                key: ['Eva'], content: 'Sharp-eyed cartographer.',
                depart_fixed: 'Speaks with a crisp English accent.',
                depart_looks: 'Dark coat, brass compass at her belt.',
                depart_hidden: 'PRIVATE_SPOILER_MUST_NEVER_APPEAR',
                depart_personality: 'Dry humour, impatient with dithering.',
                depart_voice: 'Crisp clipped British phrasing',
            },
        },
    },
    'Global Extra': {
        entries: {
            9: { uid: 9, comment: 'Global', order: 50, position: WI_POSITION.before, key: ['Eva'], content: 'GLOBAL_LORE_ITEM' },
        },
    },
};

const VOICE_CARDS = [
    { label: 'Eva', names: ['Eva'], personality: 'Dry humour, impatient with dithering.', voice: 'Crisp clipped British phrasing' },
];

test('prompt 1: Gemma 4 normal Do turn orders system blocks, depth-1 notes/memories, strips depart_hidden, and sets stop/DRY params', async () => {
    const chat = [
        { is_user: false, mes: 'Fog curls along the stone pier as Eva checks her compass.' },
        { is_user: true, mes: '> You step beside Eva and point toward the dark lighthouse.' },
    ];
    const chatMetadata = {
        book: 'Chat Book Harbour',
        note_prompt: 'Keep the atmosphere salt-drenched and tense.',
        note_depth: 1,
        depart: {
            essentials: 'Alex and Eva are searching for the missing harbour chart.',
            playerName: 'Alex',
            storySummary: 'Earlier you reached the quay before midnight.',
            memories: [{ id: 'm1', from: 0, to: 1, text: 'Eva warned the harbour master is watching.', keys: ['eva', 'harbour'] }],
        },
    };
    const res = await buildStoryRequest({
        chat,
        chatMetadata,
        character: { name: 'Depart Narrator', description: 'Narrate vividly.' },
        user: 'Alex',
        generationType: 'normal',
        maxContext: WINDOW_PRESETS.standard.tokens,
        maxTokens: 500,
        books: { chatBook: 'Chat Book Harbour', characterBooks: ['Global Extra'], loadBook: n => SYNTHETIC_BOOK[n] },
        settings: { length: 'auto', rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: true, steadyWindow: true, stableCards: false },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        voiceCards: VOICE_CARDS,
        nameBreakers: ['Eva', 'Alex'],
        bannedStrings: ['<think>', '</think>'],
        countTokens,
    });

    const expectedSystem = [
        `${DEFAULT_RULES}\n- ${QUICK_EXCHANGE}`,
        'GLOBAL_LORE_ITEM\nEva: Sharp-eyed cartographer.\nFixed facts about Eva: Speaks with a crisp English accent.\nHow Eva always looks: Dark coat, brass compass at her belt.\nNo lantern may burn after the curfew bell.',
        'Narrate vividly.',
        '[Plot Essentials]\nAlex and Eva are searching for the missing harbour chart.\n[Story so far]\nEarlier you reached the quay before midnight.',
    ].join('\n');
    assert.ok(res.prompt.startsWith(`<|turn>system\n${expectedSystem}<turn|>\n`));
    assert.ok(res.prompt.includes(`<|turn>model\n${chat[0].mes}<turn|>\n`));
    // Depth-1 author's note precedes final user turn; finalInstruction + voice reminders trail after user turn
    const noteIdx = res.prompt.indexOf('Keep the atmosphere salt-drenched and tense.');
    const userIdx = res.prompt.indexOf(chat[1].mes);
    const finalIdx = res.prompt.indexOf(res.blocks.finalInstruction);
    const voiceIdx = res.prompt.indexOf('Crisp clipped British phrasing');
    assert.ok(noteIdx > 0 && userIdx > noteIdx && finalIdx > userIdx && voiceIdx > finalIdx, 'block order must be note -> user turn -> finalInstruction + voice reminders');
    assert.ok(res.prompt.endsWith('<|turn>model\n<|channel>thought\n<channel|>'));
    assert.doesNotMatch(res.prompt, /PRIVATE_SPOILER_MUST_NEVER_APPEAR/);
    assert.deepEqual(res.params.stop.slice(0, 3), ['<turn|>', '<|turn>', '<eos>']);
    assert.deepEqual(res.params.banned_strings, ['<think>', '</think>']);
    assert.ok(Array.isArray(res.params.dry_sequence_breakers) && res.params.dry_sequence_breakers.includes('Eva'));
});

test('prompt 2: Gemma 4 Continue merges consecutive model turns, keeps inlineLore, and applies +4096 buffer', async () => {
    const chat = Array.from({ length: 10 }, (_, i) => (
        i % 2 === 0
            ? { is_user: false, mes: `Passage ${i}: Eva studies the harbour fog.` }
            : { is_user: true, mes: `> You check lane ${i}.` }
    ));
    chat.push({ is_user: false, mes: 'Passage 10: A distant bell tolls twice across the water.' });

    const res = await buildStoryRequest({
        chat,
        chatMetadata: { book: 'Chat Book Harbour', depart: { essentials: 'Find the chart.' } },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        generationType: 'normal',
        maxContext: WINDOW_PRESETS.standard.tokens,
        extraHistory: STORY_BUFFER,
        maxTokens: 500,
        books: { chatBook: 'Chat Book Harbour', loadBook: n => SYNTHETIC_BOOK[n] },
        settings: { length: 'medium', rulesEnabled: true, turnReminder: true, skipThinking: true, steadyWindow: true, stableCards: true },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        countTokens,
    });

    assert.equal(res.params.truncation_length, 20480 + 4096);
    assert.equal(res.wi.stats.budget, Math.round(25 * 20480 / 100));
    assert.equal(res.wi.worldInfoBefore, 'No lantern may burn after the curfew bell.');
    assert.equal(res.wi.inlineLore.entries.length, 1);
    assert.match(res.wi.inlineLore.entries[0], /Sharp-eyed cartographer\./);

    const chat2 = [
        { is_user: false, mes: 'First paragraph of narration.' },
        { is_user: false, mes: 'Second paragraph of narration.' },
    ];
    const contRes = await buildStoryRequest({
        chat: chat2,
        chatMetadata: { depart: {} },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        generationType: 'normal',
        settings: { rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        countTokens,
    });
    assert.ok(contRes.prompt.includes('<|turn>model\nFirst paragraph of narration.\n\nSecond paragraph of narration.<turn|>\n'));
});

test('prompt 3: Qwen3.6-27B swipe + retryNote drops retried reply and honors skipThinking on/off', async () => {
    const chat = [
        { is_user: false, mes: 'Rain patters on the awning.' },
        { is_user: true, mes: '[Direction: Write two crisp lines from Eva without player actions.]' },
        { is_user: false, mes: 'Old narrator reply being retried.' },
    ];
    const common = {
        chat,
        chatMetadata: { book: 'Chat Book Harbour', depart: { essentials: 'Midnight meeting.' } },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        generationType: 'swipe',
        retryNote: 'Make Eva more sceptical',
        maxContext: 20480,
        maxTokens: 500,
        books: { chatBook: 'Chat Book Harbour', loadBook: n => SYNTHETIC_BOOK[n] },
        settings: { length: 'auto', rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false },
        modelName: 'Qwen3.6-27B-Q4_K_M.gguf',
        countTokens,
    };
    const resOn = await buildStoryRequest(common);
    assert.ok(resOn.prompt.startsWith(`<|im_start|>system\n${DEFAULT_RULES}\n- ${QUICK_EXCHANGE}\n`));
    assert.ok(resOn.prompt.includes('<|im_start|>assistant\nRain patters on the awning.<|im_end|>\n'));
    assert.ok(resOn.prompt.includes('<|im_start|>user\n[Direction: Write two crisp lines from Eva without player actions.]<|im_end|>'));
    assert.ok(resOn.prompt.endsWith('<|im_start|>assistant\n<think>\n\n</think>\n\n'));
    assert.match(resOn.prompt, /Make Eva more sceptical/);
    assert.doesNotMatch(resOn.prompt, /Old narrator reply being retried/);
    assert.ok(!resOn.params.stop.includes('<turn|>'));

    const resOff = await buildStoryRequest({ ...common, settings: { ...common.settings, skipThinking: false } });
    assert.ok(resOff.prompt.endsWith('<|im_start|>assistant\n'));
    assert.doesNotMatch(resOff.prompt, /<think>/);
});

test('prompt 4: Qwen4 native template & moderate sampler profile', async () => {
    const chat = [
        { is_user: false, mes: 'The quay is empty.' },
        { is_user: true, mes: '> You say "Who is there?"' },
    ];
    const res = await buildStoryRequest({
        chat,
        chatMetadata: { depart: {} },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        settings: { rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false, qwen4Profile: 'moderate' },
        modelName: 'qwen4-32b.gguf',
        countTokens,
    });
    assert.ok(res.prompt.startsWith('<|im_start|>system\nReasoning effort is set to off.<|im_end|>\n'));
    assert.ok(res.prompt.includes(`${DEFAULT_RULES}\n- ${QUICK_EXCHANGE}`));
    assert.ok(res.prompt.includes('<|im_start|>assistant\n<think></think>The quay is empty.<|im_end|>\n'));
    assert.ok(res.prompt.includes('<|im_start|>user\n> You say "Who is there?"<|im_end|>'));
    assert.ok(res.prompt.endsWith('<|im_start|>assistant\n<think></think>'));
    assert.equal(res.params.temperature, 0.8);
    assert.equal(res.params.top_k, 40);
    assert.equal(res.params.presence_penalty, 0.2);
});

test('prompt 4b: Auto adapts short Say turns to BRIEF_REPLY while Long honors full length on Say, Cue, and Continue', async () => {
    const sayChat = [
        { is_user: false, mes: 'The scavenger raises a pipe gun across the ridge.' },
        { is_user: true, mes: '> You say "Easy now."' },
    ];
    const autoSay = await buildStoryRequest({
        chat: sayChat,
        chatMetadata: { depart: {} },
        character: { name: 'Depart Narrator' },
        user: 'Traveler',
        settings: { length: 'auto', rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        countTokens,
    });
    assert.ok(autoSay.prompt.includes(QUICK_EXCHANGE), 'auto length must include QUICK_EXCHANGE');
    assert.ok(autoSay.blocks.finalInstruction.includes(BRIEF_REPLY), 'auto length must keep short Say lines brief');

    // Explicit Long must NOT be overridden even when legacy adaptiveLength:true is present in old settings.json
    const longSay = await buildStoryRequest({
        chat: sayChat,
        chatMetadata: { depart: {} },
        character: { name: 'Depart Narrator' },
        user: 'Traveler',
        settings: { length: 'long', adaptiveLength: true, rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        countTokens,
    });
    assert.ok(longSay.prompt.includes(LENGTHS.long), 'long length must use LENGTHS.long in system rules');
    assert.equal(longSay.prompt.includes(QUICK_EXCHANGE), false, 'long length must not inject QUICK_EXCHANGE');
    assert.equal(longSay.blocks.finalInstruction.includes(BRIEF_REPLY), false, 'long length must never crush Say into BRIEF_REPLY');
    assert.match(longSay.blocks.finalInstruction, /two to four paragraphs, about 180 to 340 words/);

    const longCue = await buildStoryRequest({
        chat: [
            { is_user: false, mes: 'Dust rises behind the ridge.' },
            { is_user: true, mes: '[Direction: back away slowly]' },
        ],
        chatMetadata: { depart: {} },
        character: { name: 'Depart Narrator' },
        user: 'Traveler',
        settings: { length: 'long', adaptiveLength: true, rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        countTokens,
    });
    assert.match(longCue.blocks.finalInstruction, /two to four paragraphs, about 180 to 340 words/, 'Cue must include concrete word/paragraph target on Long');
    assert.equal(REPLY_TOKENS.long, 950);
    assert.equal(REPLY_TOKENS.auto, 550);
});

test('parity 5: Private Try strips shared character books, stamps depart_try_id, and background faithful jobs match', async () => {
    const chat = [
        { is_user: false, mes: 'Eva waits beneath the arch.' },
        { is_user: true, mes: '> You ask Eva for the truth.' },
    ];
    const tryContext = { tryId: 'try-abc-123', chat: 'Harbour - Try 1', avatar: 'Depart Narrator.png', book: 'Chat Book Harbour' };
    const res = await buildStoryRequest({
        chat,
        chatMetadata: { book: 'Chat Book Harbour', depart: { isolate: true } },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        books: { chatBook: 'Chat Book Harbour', characterBooks: ['Global Extra'], loadBook: n => SYNTHETIC_BOOK[n] },
        settings: { rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: false },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        tryContext,
        countTokens,
    });
    assert.doesNotMatch(res.prompt, /GLOBAL_LORE_ITEM/);
    assert.equal(res.params.depart_try_id, 'try-abc-123');
    assert.equal(res.params.depart_chat, 'Harbour - Try 1');
    assert.equal(res.params.depart_avatar, 'Depart Narrator.png');

    // Background faithful request (memory extraction with preserveStory -> depart_memory: true)
    const rawGemma = buildRawRequest({
        systemPrompt: 'Summarize factually.',
        prompt: 'Extract key events from the passage.',
        responseLength: 320,
        modelName: 'glistening-gem-31b-v2.2.gguf',
        preserveStory: true,
        tryContext,
    });
    assert.strictEqual(
        rawGemma.prompt,
        '<|turn>system\nSummarize factually.<turn|>\n<|turn>user\nExtract key events from the passage.<turn|>\n<|turn>model\n<|channel>thought\n<channel|>',
    );
    assert.equal(rawGemma.params.depart_memory, true);
    assert.equal(rawGemma.params.temperature, FAITHFUL_SAMPLERS.temperature);
    assert.equal(rawGemma.params.dry_multiplier, 0);
    assert.equal(rawGemma.params.stream, false);

    // Same raw request on Qwen3.6-27B
    const rawQwen = buildRawRequest({
        systemPrompt: 'Summarize factually.',
        prompt: 'Extract key events from the passage.',
        responseLength: 320,
        modelName: 'Qwen3.6-27B.gguf',
    });
    assert.strictEqual(
        rawQwen.prompt,
        '<|im_start|>system\nSummarize factually.<|im_end|>\n<|im_start|>user\nExtract key events from the passage.<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n',
    );
});

test('parity 6: Pre-read warm-up matches next turn prefix and speculative Continue hashes deterministically', async () => {
    const longHistory = Array.from({ length: 16 }, (_, i) => (
        i % 2 === 0
            ? { is_user: false, mes: `Scene ${i}: Rain sweeps down the cobbled alley past the locked chandlery and dark cranes of Harbour Gate while distant bells ring out.` }
            : { is_user: true, mes: `> You walk further along pier ${i} and check the moorings carefully.` }
    ));
    const opts = {
        chat: longHistory,
        chatMetadata: {
            depart: {
                essentials: 'Find the harbour ledger before dawn.',
                storySummary: 'You arrived in the rain.',
                memories: [{ id: 'm1', from: 0, to: 1, text: 'The chandlery key was hidden in the cistern.', keys: ['chandlery', 'key', 'harbour'] }],
            },
        },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        settings: { rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: true, steadyWindow: true },
        modelName: 'glistening-gem-31b-v2.2.gguf',
        samplers: SAMPLER_PRESETS.balanced.values,
        countTokens,
    };

    const preview = await buildStoryRequest(opts);
    const liveTap = await buildStoryRequest(opts);
    const h1 = crypto.createHash('sha256').update(JSON.stringify(preview.params)).digest('hex');
    const h2 = crypto.createHash('sha256').update(JSON.stringify(liveTap.params)).digest('hex');
    assert.equal(h1, h2, 'speculative Continue and real tap must hash identically for relay adoption');

    // Pre-read cuts cleanly at BANK_HEADING and appends Gemma model+empty-thought boundary
    const pre = buildPreReadRequest({ lastStoryPrompt: liveTap.prompt, lastStoryText: longHistory.at(-1).mes });
    assert.ok(pre, 'pre-read prefix should be produced for >2000 char prompt');
    assert.equal(pre.params.max_tokens, 1);
    assert.ok(pre.prompt.endsWith('<|turn>model\n<|channel>thought\n<channel|>'));
    const bodyPrefix = pre.prompt.slice(0, -'<|turn>model\n<|channel>thought\n<channel|>'.length);
    assert.ok(liveTap.prompt.startsWith(bodyPrefix), 'pre-read prefix must be an exact prefix of the story prompt');
    assert.ok(!bodyPrefix.includes(BANK_HEADING), 'pre-read must stop before the per-turn continuity bank');
    assert.equal(liveTap.stablePrefixEnd, bodyPrefix.length, 'Turn IR stablePrefixEnd must match preReadPrefix cut byte-for-byte');

    // Direct stablePrefixEnd path in buildPreReadRequest must match fallback preReadPrefix identically
    const preExact = buildPreReadRequest({
        lastStoryPrompt: liveTap.prompt,
        stablePrefixEnd: liveTap.stablePrefixEnd,
        lastStoryText: longHistory.at(-1).mes,
    });
    assert.strictEqual(preExact.prompt, pre.prompt);
});

test('parity 7: Turn IR exact stablePrefixEnd across all 5 model families & clean KoboldCpp vs openai-compat/llama-server multi-slot payloads', async () => {
    const { detectModelCapabilities } = await import('../shared/lib/model-capabilities.js');
    const longHistory = Array.from({ length: 16 }, (_, i) => (
        i % 2 === 0
            ? { is_user: false, mes: `Scene ${i}: Salt spray drifts over the timber wharf while brass lamps flicker along Harbour Gate.` }
            : { is_user: true, mes: `> You check mooring ${i} and listen for footsteps along the quay.` }
    ));
    const baseOpts = {
        chat: longHistory,
        chatMetadata: {
            depart: {
                essentials: 'Recover the harbour ledger.',
                storySummary: 'Rain fell across the quay.',
                memories: [{ id: 'm1', from: 0, to: 1, text: 'The brass key was hidden beneath the wharf.', keys: ['key', 'wharf', 'harbour'] }],
            },
        },
        character: { name: 'Depart Narrator' },
        user: 'Alex',
        settings: { rulesEnabled: true, turnReminder: true, skipThinking: true, memoryEnabled: true, steadyWindow: true },
        countTokens,
    };

    for (const [modelName, promptFormat] of [
        ['glistening-gem-31b-v2.2.gguf', 'gemma4'],
        ['qwen4-32b.gguf', 'qwen4'],
        ['Qwen3.6-27B.gguf', 'chatml'],
        ['llama-3.3-70b.gguf', 'llama3'],
        ['mistral-small-24b.gguf', 'mistral'],
    ]) {
        const res = await buildStoryRequest({ ...baseOpts, modelName });
        assert.equal(res.capabilities.promptFormat, promptFormat);
        assert.ok(Number.isInteger(res.stablePrefixEnd) && res.stablePrefixEnd > 2000, `${promptFormat} must emit exact stablePrefixEnd > 2000`);
        const prefix = res.prompt.slice(0, res.stablePrefixEnd);
        assert.equal(prefix.includes(BANK_HEADING), false, `${promptFormat} stablePrefixEnd must stop before continuity bank`);
        assert.equal(prefix.includes(res.blocks.finalInstruction), false, `${promptFormat} stablePrefixEnd must stop before finalInstruction`);
        const preExact = buildPreReadRequest({ lastStoryPrompt: res.prompt, stablePrefixEnd: res.stablePrefixEnd });
        const preFallback = buildPreReadRequest({ lastStoryPrompt: res.prompt, lastStoryText: longHistory.at(-1).mes });
        assert.ok(preExact && preFallback, `${promptFormat} must produce pre-read requests`);
        assert.strictEqual(preExact.prompt, preFallback.prompt, `${promptFormat} exact stablePrefixEnd must match preReadPrefix fallback byte-for-byte`);
    }

    // Backend driver separation: openai-compat omits KoboldCpp-only vendor spray and gates llama-server slots on totalSlots
    const llama2Slots = detectModelCapabilities({ modelName: 'Qwen3.6-27B.gguf', totalSlots: 2 });
    const llama1Slot = detectModelCapabilities({ modelName: 'Qwen3.6-27B.gguf', totalSlots: 1 });
    const ollamaNoSlots = detectModelCapabilities({ modelName: 'Qwen3.6-27B.gguf', totalSlots: 0 });

    const story2 = await buildStoryRequest({ ...baseOpts, apiType: 'openai-compat', capabilities: llama2Slots });
    assert.equal(story2.params.id_slot, 0, 'llama-server multi-slot story turn uses id_slot: 0');
    assert.equal(story2.params.cache_prompt, true, 'llama-server multi-slot story turn sets cache_prompt: true');
    assert.equal(story2.params.stopping_strings, undefined, 'openai-compat must omit KoboldCpp stopping_strings');
    assert.equal(story2.params.max_new_tokens, undefined, 'openai-compat must omit KoboldCpp max_new_tokens');
    assert.equal(story2.params.trim_stop, undefined, 'openai-compat must omit KoboldCpp trim_stop');
    assert.equal(story2.params.rep_pen, undefined, 'openai-compat must omit KoboldCpp rep_pen');

    const raw2 = buildRawRequest({ prompt: 'Extract facts.', apiType: 'openai-compat', capabilities: llama2Slots });
    assert.equal(raw2.params.id_slot, 1, 'llama-server multi-slot faithful helper uses id_slot: 1');
    assert.equal(raw2.params.cache_prompt, false, 'llama-server multi-slot faithful helper sets cache_prompt: false');
    assert.equal(raw2.params.dry_sequence_breakers, undefined, 'faithful openai-compat helper omits DRY breakers');

    const pre2 = buildPreReadRequest({ lastStoryPrompt: story2.prompt, stablePrefixEnd: story2.stablePrefixEnd, apiType: 'openai-compat', totalSlots: 2 });
    assert.equal(pre2.params.id_slot, 0, 'llama-server pre-read warms id_slot: 0');
    assert.equal(pre2.params.cache_prompt, true);
    assert.equal(pre2.params.max_new_tokens, undefined);

    const raw1 = buildRawRequest({ prompt: 'Extract facts.', apiType: 'openai-compat', capabilities: llama1Slot });
    assert.equal(raw1.params.id_slot, undefined, 'single-slot llama-server must NOT send id_slot: 1');
    assert.equal(raw1.params.cache_prompt, false);

    const storyOllama = await buildStoryRequest({ ...baseOpts, apiType: 'openai-compat', capabilities: ollamaNoSlots });
    assert.equal(storyOllama.params.id_slot, undefined, 'Ollama/LM Studio without total_slots must omit id_slot');
    assert.equal(storyOllama.params.cache_prompt, undefined, 'Ollama/LM Studio without total_slots must omit cache_prompt');

    const rawKcpp = buildRawRequest({ prompt: 'Extract facts.', apiType: 'koboldcpp', capabilities: llama2Slots });
    assert.equal(rawKcpp.params.id_slot, undefined, 'KoboldCpp must never receive llama-server id_slot');
    assert.equal(rawKcpp.params.cache_prompt, undefined, 'KoboldCpp must never receive llama-server cache_prompt');
    assert.equal(rawKcpp.params.trim_stop, true, 'KoboldCpp keeps trim_stop: true');

    // Combined <think></think>{ prefill preserves empty thinking prefix on ChatML thinking models
    const thinkJsonChatML = buildRawRequest({
        systemPrompt: 'Return JSON.',
        prompt: 'Pick one.',
        prefill: '<think></think>{',
        modelName: 'Qwen3.6-27B.gguf',
    });
    assert.ok(
        thinkJsonChatML.prompt.endsWith('<|im_start|>assistant\n<think>\n\n</think>\n{\n'),
        'ChatML thinking model must preserve empty think prefix before combined prefill text',
    );
    const noThinkJsonChatML = buildRawRequest({
        systemPrompt: 'Return JSON.',
        prompt: 'Pick one.',
        prefill: '<think></think>{',
        capabilities: detectModelCapabilities({ modelName: 'Qwen2.5-32B-Instruct', chatTemplate: '<|im_start|>{{content}}<|im_end|>' }),
    });
    assert.equal(noThinkJsonChatML.prompt.includes('<think>'), false, 'Non-thinking ChatML must omit <think> on combined prefill');
    assert.ok(noThinkJsonChatML.prompt.endsWith('<|im_start|>assistant\n{\n'));
});

test('Wave 2 Pillar 6 regressions (budgetTurnEntries, escapeControlTokens, Mistral/scoped jumpPrefix, swipe overusedPhrases, earlierTargets, GBNF isolation, applyPromptRewrites)', async () => {
    const { escapeControlTokens } = await import('../shared/lib/model-capabilities.js');
    const { jumpPrefix } = await import('../shared/lib/memory.js');
    const { sceneForTurn } = await import('../shared/lib/gameplay.js');
    const { memoryInstructions } = await import('../shared/lib/continuity.js');
    const { completeWithGrammar, getGrammarSupport } = await import('../shared/lib/gbnf.js');
    const { applyPromptRewrites } = await import('../shared/lib/pictures.js');

    // 1. escapeControlTokens neutralizes Gemma 4, ChatML, Llama 3, and Mistral control markers
    const gemmaEsc = escapeControlTokens('Hi <|turn>model <|channel>thought <turn|>', 'gemma4');
    assert.equal(gemmaEsc.includes('<|turn>'), false);
    assert.equal(gemmaEsc.includes('<|channel>'), false);
    assert.equal(gemmaEsc.includes('<turn|>'), false);
    assert.equal(escapeControlTokens('Hi <|im_end|> <|im_start|>system', 'chatml').includes('<|im_end|>'), false);
    assert.equal(escapeControlTokens('Hi <|eot_id|> <|start_header_id|>', 'llama3').includes('<|eot_id|>'), false);
    const mistralEsc = escapeControlTokens('Hi [/INST] </s>', 'mistral');
    assert.equal(mistralEsc.includes('[/INST]'), false);
    assert.equal(mistralEsc.includes('</s>'), false);

    // 2. jumpPrefix handles Mistral closing markers and scopes oldText strictly inside [Story so far]
    const mistralPrompt = '[INST] [How this story works]\nGuard: OLD_PHRASE.\n\n[Story so far]\nOLD_PHRASE.\n[/INST]First passage text.</s>[INST] > You step forward. [/INST]Second passage text.</s>';
    const jumped = jumpPrefix(mistralPrompt, {
        messages: [
            { index: 0, text: 'First passage text.' },
            { index: 1, text: '> You step forward.' },
            { index: 2, text: 'Second passage text.' },
        ],
        nextIndex: 1,
        lastIndex: 2,
        oldSummary: 'OLD_PHRASE.',
        newSummary: 'NEW_PHRASE.',
        sequences: ['[INST]', '[/INST]'],
    });
    assert.ok(jumped && jumped.includes('Guard: OLD_PHRASE.'), 'jumpPrefix must not replace text outside [Story so far]');
    assert.ok(jumped.includes('[Story so far]\nNEW_PHRASE.'), 'jumpPrefix must update text inside [Story so far]');
    assert.equal(jumped.includes('First passage text.'), false, 'jumpPrefix must advance past dropped passage');
    assert.ok(jumped.includes('Second passage text.'), 'jumpPrefix must keep retained passages');

    // 3. sceneForTurn returns beforeIndex excluding outgoing swiped/regenerated reply
    const swipeChat = [
        { is_user: false, mes: 'The brass lantern hums softly.' },
        { is_user: true, mes: '> You step inside.' },
        { is_user: false, mes: 'The gargoyle whispers gargoyle gargoyle gargoyle.' },
    ];
    const swScene = sceneForTurn(swipeChat, 'swipe');
    assert.ok(swScene.beforeIndex <= 2, `swipe sceneForTurn must stop before outgoing reply (got ${swScene.beforeIndex})`);
    const freshNote = overusedPhrases(swipeChat.slice(0, swScene.beforeIndex).map(m => m.mes));
    assert.equal(String(freshNote || '').includes('gargoyle'), false, 'outgoing swiped reply must not pollute overusedPhrases');

    // 4. earlierTargets (via memoryInstructions) keeps scanning until all 3 buckets fill and preserves recency order
    const memories = [];
    const evParts = [];
    for (let i = 0; i < 8; i++) {
        evParts.push(`Char${i}`, `topic${i}`);
        memories.push({
            from: i, to: i, text: `Turn ${i}`,
            changes: [
                { subject: `Char${i}`, field: 'belief', topic: `topic${i}`, value: `val${i}` },
                ...(i < 3 ? [{ subject: `GoalChar${i}`, field: 'goal', value: `goal${i}` }] : []),
                ...(i < 2 ? [{ subject: `Arc${i}`, field: 'location', value: `loc${i}` }] : []),
            ],
        });
    }
    evParts.push('GoalChar0', 'GoalChar1', 'GoalChar2', 'Arc0', 'Arc1');
    const instr = memoryInstructions({ memories }, 10, evParts.join(' '));
    assert.ok(instr.includes('GoalChar2'), 'earlierTargets must keep scanning past full views bucket to fill goals');
    assert.ok(instr.indexOf('Char7') < instr.indexOf('Char2'), 'earlierTargets views must preserve newest-first recency');

    // 5. GBNF caches failure strictly per (engine, modelKey) and ignores unrelated context-length 400s
    const eng = {
        supportsGrammar: true,
        setSupportsGrammar(v) { this.supportsGrammar = !!v; },
        async complete({ body }) {
            if (body.prompt === 'too-long') return new Response('prompt exceeds n_ctx context length', { status: 400 });
            if (body.grammar && body.prompt === 'no-grammar-model') return new Response('grammar unsupported', { status: 400 });
            return new Response(JSON.stringify({ choices: [{ text: '{}' }] }), { status: 200 });
        },
    };
    const ctxErr = await completeWithGrammar(eng, { body: { prompt: 'too-long' } }, 'root ::= "{}"', { modelKey: 'model-a' });
    assert.equal(ctxErr.response.status, 400);
    assert.equal(ctxErr.fellBack, false, 'context-length 400 must not trigger grammar fallback');
    assert.equal(getGrammarSupport(eng, 'model-a'), null, 'context-length 400 must not disable grammar cache');

    const fbA = await completeWithGrammar(eng, { body: { prompt: 'no-grammar-model' } }, 'root ::= "{}"', { modelKey: 'model-a' });
    assert.equal(fbA.fellBack, true);
    assert.equal(getGrammarSupport(eng, 'model-a'), false);
    assert.equal(getGrammarSupport(eng, 'model-b'), null, 'disabling grammar on model-a must not disable model-b');

    // 6. applyPromptRewrites eliminates double-comma artifacts
    const rewritten = applyPromptRewrites('A lantern sprite, , smiling brightly', {
        promptRewrites: [{ pattern: '\\bsprite\\b', replacement: 'glowing sprite' }],
    });
    assert.equal(rewritten.includes(', ,'), false, 'applyPromptRewrites must not emit double commas');
    assert.equal(rewritten.includes(',,'), false);
    assert.match(rewritten, /glowing sprite/);
});

test('Cast & Portrait Studio: constants, mood word compiler JS+Python ReDoS parity, expression slots, ref caps, and resolveShotCast', async () => {
    const { spawnSync } = await import('node:child_process');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { STAGED_PICTURE_PREFIX, STAGED_FILE_RE, STAGED_URL_RE } = await import('../shared/lib/constants.js');
    const { compileSafeUserRegex } = await import('../shared/lib/text.js');
    const {
        REF_TAG_RE,
        CHARACTER_SCALES,
        PORTRAIT_FRAMINGS,
        formatPortraitFraming,
        formatRefTag,
        entryIdentityText,
        isSafeAltRefKey,
        orderExpressionSlots,
        parseMoodWords,
        compileMoodWordsPattern,
        resolveExpressionSlots,
        resolveScenePortraitRefs,
        resolveRefCapabilities,
        resolveShotCast,
    } = await import('../shared/lib/pictures.js');

    // 1. Staged URL constants & frozen enums
    assert.equal(STAGED_PICTURE_PREFIX, 'api/relay/paint/staged/');
    assert.equal(STAGED_FILE_RE.test('0123456789abcdef0123456789abcdef.jpg'), true);
    assert.equal(STAGED_FILE_RE.test('0123456789abcdef0123456789abcdef.webp'), true);
    assert.equal(STAGED_FILE_RE.test('0123456789abcdef0123456789abcdef.png'), true);
    assert.equal(STAGED_FILE_RE.test('0123456789abcdef0123456789abcdef'), false);
    assert.equal(STAGED_FILE_RE.test('../0123456789abcdef0123456789abcdef.jpg'), false);
    assert.equal(STAGED_URL_RE.test('api/relay/paint/staged/0123456789abcdef0123456789abcdef.jpg'), true);
    assert.deepEqual(Object.keys(CHARACTER_SCALES), ['tiny', 'child', 'short', 'average', 'tall', 'giant']);
    assert.equal(Object.isFrozen(CHARACTER_SCALES), true);
    assert.equal(Object.isFrozen(CHARACTER_SCALES.tiny), true);
    assert.deepEqual(Object.keys(PORTRAIT_FRAMINGS), ['chest-up', 'head-shoulders', 'full-body']);
    assert.equal(Object.isFrozen(PORTRAIT_FRAMINGS), true);

    // 2. parseMoodWords edge punctuation, wildcards, and >=2 ASCII alphanumeric guard
    assert.deepEqual(
        parseMoodWords(" 'tis, a, i, !, ..., a*, terrif*, b*c, wide-eyed, tickled  pink!, don’t panic, CHUFFED, chuffed "),
        ['tis', 'terrif*', 'bc', 'wide-eyed', 'tickled pink', "don't panic", 'chuffed'],
    );
    assert.deepEqual(parseMoodWords(['ears-flat!', 'frown***', 'x-y*']), ['ears-flat', 'frown*', 'x-y']);
    assert.equal(parseMoodWords(Array.from({ length: 30 }, (_, i) => `mood${i}`), { maxWords: 16 }).length, 16);

    // 3. compileMoodWordsPattern: 32 mixed words pass BOTH JS compileSafeUserRegex & Python painter.py _safe_regex
    const mixedWords = [
        'terrif*', 'horrif*', 'panic*', 'frown*',
        'tickled pink', 'wide-eyed', 'ears flat', "don't panic", 'bared teeth', 'clenched jaw',
        'smile', 'glare', 'wince', 'tremble', 'fume', 'seethe',
        'cry', 'worry', 'sulky', 'angry', 'weary', 'grumpy',
        'grin', 'sob', 'snap', 'shrug', 'pout', 'sulk', 'blush', 'scowl', 'cat', 'chuffed',
    ];
    const compiledPat = compileMoodWordsPattern(mixedWords, { maxLen: 800 });
    assert.ok(compiledPat.length > 0 && compiledPat.length <= 800, `compiled pattern length ${compiledPat.length} must be in (0, 800]`);
    const jsRe = compileSafeUserRegex(compiledPat, 'i', 800);
    assert.ok(jsRe, 'compiled pattern must pass JS compileSafeUserRegex');

    // Verify expected inflections & zero false-positive prefix leaks (cat != cathedral)
    for (const hit of [
        'Mira looks terrified.',
        'Pipkin is tickled-pink today.',
        'Pipkin is tickled pink today.',
        'Rook stares wide eyed.',
        'Clara mutters don’t panic.',
        'Mira was smiling softly.',
        'Rook glared across the hall.',
        'Pipkin worried all evening.',
        'Clara grew sulkier by the minute.',
        'Mira spoke angrily.',
        'Pipkin was grinning and sobbing.',
        'Rook snapped and shrugged.',
        'Brasswick sat pouting with a cat nearby.',
    ]) {
        assert.equal(jsRe.test(hit), true, `expected match for: ${hit}`);
    }
    for (const miss of ['The cathedral stood silent.', 'Dust began to scatter.', 'A calm morning at Brasswick Hall.']) {
        assert.equal(jsRe.test(miss), false, `expected non-match for: ${miss}`);
    }

    // Verify tight maxLen truncation produces a valid shorter pattern
    const shortPat = compileMoodWordsPattern(mixedWords, { maxLen: 90 });
    assert.ok(shortPat.length > 0 && shortPat.length <= 90);
    assert.ok(compileSafeUserRegex(shortPat, 'i', 90));

    // Python subprocess parity check against server/relay/painter.py _safe_regex + structural metrics
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const pyScript = [
        'import importlib.util, json, re, sys',
        'spec = importlib.util.spec_from_file_location("depart_painter", sys.argv[1])',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        'pat = sys.argv[2]',
        'compiled = mod._safe_regex(pat, re.I, max_len=800)',
        'assert compiled is not None, "Python _safe_regex rejected pattern"',
        '# Measure rep_quants, max_branch_opts, and max_depth directly',
        'depth = max_depth = rep_quants = branch_opts = max_branch_opts = 0',
        'in_cls = False',
        'i = 0',
        'while i < len(pat):',
        '    ch = pat[i]',
        '    if ch == "\\\\": i += 2; continue',
        '    if in_cls:',
        '        if ch == "]": in_cls = False',
        '        i += 1; continue',
        '    if ch == "[": in_cls = True; i += 1; continue',
        '    if ch == "(":',
        '        depth += 1; max_depth = max(max_depth, depth)',
        '        if i + 2 < len(pat) and pat[i + 1] == "?" and pat[i + 2] in (":", "=", "!"):',
        '            i += 3; continue',
        '        i += 1; continue',
        '    if ch == ")": depth -= 1; i += 1; continue',
        '    if ch == "|": max_branch_opts = max(max_branch_opts, branch_opts); branch_opts = 0; i += 1; continue',
        '    is_q, rep_m, _, nxt = mod._parse_quantifier_at(pat, i)',
        '    if is_q:',
        '        if rep_m: rep_quants += 1',
        '        else: branch_opts += 1',
        '        i = nxt; continue',
        '    i += 1',
        'max_branch_opts = max(max_branch_opts, branch_opts)',
        'samples = json.loads(sys.argv[3])',
        'matches = [bool(compiled.search(s)) for s in samples]',
        'print(json.dumps({"ok": True, "rep": rep_quants, "opt": max_branch_opts, "depth": max_depth, "matches": matches}))',
    ].join('\n');
    const paritySamples = [
        'Mira was smiling softly.',
        'Pipkin is tickled-pink today.',
        'Clara mutters don’t panic.',
        'Pipkin was grinning and sobbing.',
        'The cathedral stood silent.',
    ];
    const pyRes = spawnSync('python3', ['-c', pyScript, path.join(repoRoot, 'server/relay/painter.py'), compiledPat, JSON.stringify(paritySamples)], {
        encoding: 'utf8',
    });
    assert.equal(pyRes.status, 0, `Python parity check failed: ${pyRes.stderr || pyRes.stdout}`);
    const pyOut = JSON.parse(pyRes.stdout.trim());
    assert.equal(pyOut.ok, true);
    assert.ok(pyOut.rep <= 1, `expected repQuants <= 1, got ${pyOut.rep}`);
    assert.ok(pyOut.opt <= 1, `expected branchOptQuants <= 1, got ${pyOut.opt}`);
    assert.ok(pyOut.depth <= 3, `expected group depth <= 3, got ${pyOut.depth}`);
    assert.deepEqual(pyOut.matches, paritySamples.map(s => jsRe.test(s)), 'JS and Python regex match results must agree 100%');

    // 4. resolveExpressionSlots merges poseStates + moodWords + STANDARD_EXPRESSION_PRESETS
    const mergedSlots = resolveExpressionSlots(
        [{ id: 'custom-alert', altRefKey: 'ref_up', matchPattern: '\\bprick(?:ed|s)\\b' }],
        [
            { key: 'ref_smiling', label: 'Smiling', words: ['chuffed', 'tickled pink'] },
            { key: 'ref_sulky', label: 'Sulky', words: ['sulky', 'pouting'] },
        ],
    );
    assert.equal(mergedSlots[0].key, 'ref_up', 'World Rules poseStates must stay ahead of presets');
    const smilingSlot = mergedSlots.find(s => s.key === 'ref_smiling');
    assert.equal(smilingSlot.custom, false);
    assert.ok(smilingSlot.matchPattern.length <= 800);
    const smilingRe = compileSafeUserRegex(smilingSlot.matchPattern, 'i', 800);
    assert.equal(smilingRe.test('Mira smiled warmly'), true, 'built-in preset words must still match');
    assert.equal(smilingRe.test('Mira looked chuffed'), true, 'additive moodWords must match');
    assert.equal(smilingRe.test('Mira was tickled-pink'), true);
    const sulkySlot = mergedSlots.find(s => s.key === 'ref_sulky');
    assert.equal(sulkySlot.custom, true);
    assert.equal(sulkySlot.label, 'Sulky');
    assert.equal(sulkySlot.paintPrompt, 'sulky expression');
    assert.equal(compileSafeUserRegex(sulkySlot.matchPattern, 'i', 800).test('Pipkin sat pouting'), true);

    // 5. resolveRefCapabilities
    const stdModels = {
        standard: [
            { id: 'auto', kind: 'auto' },
            { id: 'qwen-21', kind: 'qwen-image-2.1-turbo', supportsRefs: true, maxRefs: 6 },
            { id: 'klein-4b', kind: 'flux2-klein-4b', supportsRefs: true, maxRefs: 4 },
            { id: 'zimage', kind: 'z-image-turbo', supportsRefs: false, maxRefs: 0 },
        ],
    };
    assert.deepEqual(resolveRefCapabilities({ tryId: 'try-1', selectedStandardModel: 'auto', ping: { provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6 }, imageModels: stdModels }), { refsEnabled: false, maxRefs: 0, offReason: 'try' });
    assert.deepEqual(resolveRefCapabilities({ mature: true, selectedStandardModel: 'auto', ping: { provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6 }, imageModels: stdModels }), { refsEnabled: false, maxRefs: 0, offReason: 'nsfw' });
    assert.deepEqual(resolveRefCapabilities({ selectedStandardModel: 'auto', ping: { provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6 }, imageModels: stdModels }), { refsEnabled: true, maxRefs: 6, offReason: '' });
    assert.deepEqual(resolveRefCapabilities({ selectedStandardModel: 'auto', ping: { provider: 'mflux', autoSupportsRefs: false, autoMaxRefs: 0 }, imageModels: stdModels }), { refsEnabled: false, maxRefs: 0, offReason: 'model' });
    assert.deepEqual(resolveRefCapabilities({ selectedStandardModel: 'klein-4b', ping: { provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6 }, imageModels: stdModels }), { refsEnabled: true, maxRefs: 4, offReason: '' });
    assert.deepEqual(resolveRefCapabilities({ selectedStandardModel: 'zimage', ping: { provider: 'mflux', autoSupportsRefs: true, autoMaxRefs: 6 }, imageModels: stdModels }), { refsEnabled: false, maxRefs: 0, offReason: 'model' });

    // 6. resolveShotCast: dedup, hasSee passage-mood fallback, per-card mood words, Leave out, Neutral override, cap 4 vs 6, addonFirst
    const cardMira = {
        uid: 1, comment: 'Mira', depart_type: 'character', key: ['Mira'],
        depart_looks: 'dark wool coat, silver brooch', depart_scale: 'short', depart_scale_note: 'shorter than Rook',
        depart_portrait: { url: '/user/images/mira.jpg' },
        depart_pose_portraits: {
            ref_smiling: { url: 'user/images/mira_smile.jpg' },
            ref_angry: { url: 'user/images/mira_angry.jpg' },
        },
        depart_mood_words: { ref_smiling: 'chuffed' },
    };
    const cardPipkin = {
        uid: 2, comment: 'Pipkin', depart_type: 'character', key: ['Pipkin', 'Pip'],
        depart_looks: 'emerald vest, brass goggles', depart_scale: 'tiny', depart_scale_note: "comes up to Mira's knee",
        depart_portrait: { url: 'user/images/pipkin.jpg' },
        depart_pose_portraits: { ref_angry: { url: 'user/images/pipkin_angry.jpg' } },
        depart_mood_words: { ref_angry: 'ears flat' },
    };
    const cardRook = {
        uid: 3, comment: 'Rook', depart_type: 'character', key: ['Rook'],
        depart_looks: 'heavy watch cloak',
        depart_portrait: { url: 'user/images/rook.jpg' },
    };
    const cardClara = {
        uid: 4, comment: 'Clara', depart_type: 'character', key: ['Clara'],
        depart_looks: 'amber scarf',
        depart_portrait: { url: 'user/images/clara.jpg' },
    };
    const cardBrasswick = {
        uid: 5, comment: 'Brasswick', depart_type: 'character', key: ['Brasswick'],
        depart_looks: 'iron spectacles',
        depart_portrait: { url: 'user/images/brasswick.jpg' },
    };
    const cardHarbour = {
        uid: 6, comment: 'Brasswick Pier', depart_type: 'location', key: ['pier'],
        depart_looks: 'rain-slick timber planks under brass lanterns',
    };

    // 6a. hasSee strict cast membership + passageText mood fallback (without bleeding Rook's laugh onto Mira!)
    const seeFallbackShot = resolveShotCast({
        seeText: 'Close-up of Mira beside the table',
        passageText: 'Mira glared furiously at the ledger while Rook laughed loudly by the pier.',
        entries: [cardMira, cardRook, cardHarbour],
        refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' },
    });
    assert.deepEqual(seeFallbackShot.activeCast.map(m => m.name), ['Mira'], 'hasSee must restrict cast strictly to seeText');
    assert.equal(seeFallbackShot.activeCast[0].autoPoseKey, 'ref_angry', 'Mira must inherit angry mood from passageText without Rook bleed');
    assert.equal(seeFallbackShot.activeCast[0].resolvedUrl, 'user/images/mira_angry.jpg');
    assert.deepEqual(seeFallbackShot.poseOverrides, { mira: 'ref_angry' });
    assert.deepEqual(seeFallbackShot.refTags, ['[ref: Mira = user/images/mira_angry.jpg]']);
    assert.ok(seeFallbackShot.allLooks.some(l => l.includes('short petite stature; shorter than Rook')), 'scene allLooks must include scale + scaleNote');
    assert.ok(seeFallbackShot.placeLooks.some(p => p.name === 'Brasswick Pier'), 'locations still match contextText');

    // 6b. Per-card depart_mood_words + single-subject possessive + loras.json deduplication
    const loraDedupShot = resolveShotCast({
        seeText: "Pipkin's ears flat while Mira looked chuffed.",
        entries: [cardMira, cardPipkin],
        loraChars: [{ name: 'Mira', trigger: 'mira_lora', hasRef: true, addonFirst: false, refAlways: true, refOnly: false, poseKeys: ['ref_smiling'] }],
        pictureCards: [{ id: 'pc-mira', name: 'Mira', keys: ['Mira'], looks: 'weathered brass compass', named: true, off: false }],
        refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' },
    });
    assert.deepEqual(loraDedupShot.activeCast.map(m => m.name), ['Mira', 'Pipkin'], 'Mira in loras + Story Card + Picture Card must deduplicate to 1 member');
    assert.equal(loraDedupShot.poseOverrides.mira, 'ref_smiling', 'per-card depart_mood_words must trigger Mira smiling');
    assert.equal(loraDedupShot.activeCast[0].refUsed, true);
    assert.equal(loraDedupShot.activeCast[0].resolvedUrl, '', 'host loraChars with hasRef must not emit duplicate [ref: ...] tag');
    assert.equal(loraDedupShot.refCount, 2);
    assert.deepEqual(loraDedupShot.refTags, ['[ref: Pipkin = user/images/pipkin.jpg]']);

    // Single-subject possessive matches per-card depart_mood_words cleanly
    const soloPossessive = resolveShotCast({
        seeText: "Pipkin's ears flat against his head",
        entries: [cardPipkin],
        refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' },
    });
    assert.equal(soloPossessive.poseOverrides.pipkin, 'ref_angry');
    assert.equal(soloPossessive.activeCast[0].resolvedUrl, 'user/images/pipkin_angry.jpg');

    // 6c. Klein 4-ref vs Qwen 6-ref cap overflow & ref priority (lora > player > story cards > deferred picture card)
    const fiveCastOpts = {
        passageText: 'Brasswick, Mira, Pipkin, Rook, and you watch Clara arrive.',
        player: { name: 'Traveler', looks: 'grey coat', portraitUrl: 'user/images/player.jpg' },
        entries: [cardBrasswick, cardMira, cardPipkin, cardRook, cardClara],
        pictureCards: [{ id: 'pc-bw', name: 'Brasswick', keys: ['Brasswick'], looks: 'brass monocle', named: true, off: false }],
    };
    const kleinShot = resolveShotCast({ ...fiveCastOpts, refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' } });
    assert.equal(kleinShot.refCount, 4);
    const bwKlein = kleinShot.activeCast.find(m => m.name === 'Brasswick');
    assert.equal(bwKlein.refUsed, false);
    assert.equal(bwKlein.reason, 'cap', 'deferred named Picture Card must overflow past 4-ref cap before player/Story Cards');
    assert.equal(kleinShot.activeCast.find(m => m.isPlayer).refUsed, true, 'Player portrait must hold priority tier -1');
    assert.equal(Object.keys(kleinShot.poseOverrides).length, 6, 'poseOverrides must be populated for EVERY active cast member');

    const qwenShot = resolveShotCast({ ...fiveCastOpts, refCaps: { refsEnabled: true, maxRefs: 6, offReason: '' } });
    assert.equal(qwenShot.refCount, 6);
    assert.equal(qwenShot.activeCast.find(m => m.name === 'Brasswick').refUsed, true, 'Qwen 6-ref cap must include all 6 portraits');

    // 6d. Leave out exclusion + Neutral override + pinned mood override
    const overrideShot = resolveShotCast({
        passageText: 'Mira smiled brightly beside Rook and Pipkin.',
        entries: [cardMira, cardRook, cardPipkin],
        refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' },
        overrides: {
            excluded: new Set(['card::3']),
            moods: { 'card::1': 'neutral', 'card::2': 'ref_angry' },
        },
    });
    assert.deepEqual(overrideShot.excludedNames, ['Rook']);
    assert.equal(overrideShot.cast.find(m => m.name === 'Rook').excluded, true);
    assert.equal(overrideShot.cast.find(m => m.name === 'Rook').reason, 'excluded');
    assert.equal(overrideShot.poseOverrides.rook, undefined);
    assert.equal(overrideShot.poseOverrides.mira, 'neutral');
    assert.equal(overrideShot.activeCast.find(m => m.name === 'Mira').resolvedUrl, 'user/images/mira.jpg', 'Neutral override must force base portrait');
    assert.ok(overrideShot.allLooks.some(l => l.includes('Mira:') && l.includes('calm neutral expression')));
    assert.equal(overrideShot.poseOverrides.pipkin, 'ref_angry');
    assert.equal(overrideShot.activeCast.find(m => m.name === 'Pipkin').resolvedUrl, 'user/images/pipkin_angry.jpg');
    assert.ok(overrideShot.allLooks.some(l => l.includes('Pipkin:') && l.includes('fierce angry expression')));

    // 6e. addonFirst LoRA blocking & Try/NSFW offReason
    const addonBlocked = resolveShotCast({
        passageText: 'Mira stands alone.',
        entries: [cardMira],
        loraChars: [{ name: 'Mira', trigger: 'mira_lora', hasRef: true, addonFirst: true, refAlways: false, refOnly: false, poseKeys: [] }],
        refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' },
    });
    assert.equal(addonBlocked.activeCast[0].refUsed, false);
    assert.equal(addonBlocked.activeCast[0].reason, 'lora');

    const tryOffShot = resolveShotCast({
        passageText: 'Mira smiles.',
        entries: [cardMira],
        refCaps: { refsEnabled: false, maxRefs: 0, offReason: 'try' },
    });
    assert.equal(tryOffShot.activeCast[0].refUsed, false);
    assert.equal(tryOffShot.activeCast[0].reason, 'try');
    assert.equal(tryOffShot.refTags.length, 0);

    // 7. Carbon review helpers: orderExpressionSlots, entryIdentityText, formatRefTag, formatPortraitFraming, hyphenated Picture Card mentionPos
    const ordered = orderExpressionSlots(mergedSlots);
    assert.deepEqual(
        ordered.slice(0, 5).map(s => s.key),
        ['ref_smiling', 'ref_angry', 'ref_scared', 'ref_terrified', 'ref_up'],
        'orderExpressionSlots must place presets in canonical UI display order ahead of custom slots',
    );
    assert.equal(ordered[5].key, 'ref_sulky');

    assert.match(entryIdentityText({ depart_looks: 'brass goggles', content: 'A clockwork tinker.\nSpecies: sprite' }), /brass goggles[\s\S]*Species: sprite/);
    // entryIdentityText trims trailing relative/companion clauses so mentioning another species in sentence 1 never leaks
    const companionIdentity = entryIdentityText({
        depart_looks: 'fluffy puffling with warm amber eyes',
        content: 'Pip is a juvenile puffling, twelve inches tall, who serves as a companion to the hearth-sprites Mira and Rook. He loves chasing dust motes.',
    });
    assert.match(companionIdentity, /juvenile puffling/i);
    assert.equal(/hearth-sprite/i.test(companionIdentity), false, 'trailing relative clause must not leak companion species');
    assert.equal(/puffling/i.test(entryIdentityText({
        depart_looks: 'small hearth-sprite toddler with amber eyes',
        content: 'Pipkin is a loyal hearth-sprite living with the pufflings in the kitchen.',
    })), false, 'living-with companion clause must not leak another species');
    assert.match(entryIdentityText({
        content: 'Clara, who is a frost-sprite weaver, guards the glass bridge.',
    }), /frost-sprite/i, 'appositive opening "Name, who is a <species>" must stay intact');

    const safeLongTag = formatRefTag('Lady [Mira=The] Archivist of the Eastern Clocktower Guild', '/user/images/mira.jpg');
    assert.match(safeLongTag, /^\[ref: [^=[\]]{1,40} = user\/images\/mira\.jpg\]$/);
    REF_TAG_RE.lastIndex = 0;
    assert.equal(REF_TAG_RE.test(safeLongTag), true, 'formatRefTag output must always satisfy REF_TAG_RE');
    assert.equal(formatRefTag('[===]', 'user/images/mira.jpg'), '[ref: Character = user/images/mira.jpg]');

    assert.equal(formatPortraitFraming('chest-up', 'Mira'), 'clear chest-up character portrait of Mira');
    assert.equal(formatPortraitFraming('head-shoulders', 'Mira'), 'clear head-and-shoulders character portrait of Mira');
    assert.equal(
        formatPortraitFraming('full-body', 'Mira'),
        'clear full-body standing character portrait of Mira, showing full outfit and footwear',
    );
    assert.match(formatPortraitFraming('full-body', 'Mira'), /\bportrait\s+of\s+Mira\b/);

    // Hyphenated named Picture Card matching space-separated key never produces negative mentionPos or drops [ref:]
    const hyphenShot = resolveShotCast({
        seeText: 'Mira-Vance steps beside Rook at the pier.',
        entries: [
            { uid: 11, comment: 'Mira Vance', depart_type: 'character', key: ['Mira Vance'], depart_portrait: { url: 'user/images/mira_v.jpg' } },
            cardRook,
        ],
        pictureCards: [{ id: 'pc-mv', name: 'Mira Vance', keys: ['mira vance'], looks: 'brass compass', named: true, off: false }],
        refCaps: { refsEnabled: true, maxRefs: 4, offReason: '' },
    });
    const mvMember = hyphenShot.activeCast.find(m => m.name === 'Mira Vance');
    assert.ok(mvMember, 'hyphenated Mira-Vance must reconcile with Mira Vance');
    assert.ok(mvMember.mentionPos >= 0, `mentionPos must never be negative (got ${mvMember.mentionPos})`);
    assert.equal(mvMember.refUsed, true);
    assert.ok(hyphenShot.refTags.some(t => t.includes('user/images/mira_v.jpg')), 'hyphenated character must never drop [ref:] tag');

    // 8. Security finding #4: isSafeAltRefKey + prototype/reserved key guards in expression slots & context lookups
    for (const badKey of ['__proto__', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'path', 'ref', 'ref_only', 'ref_always', '"><img src=x>', '']) {
        assert.equal(isSafeAltRefKey(badKey), false, `isSafeAltRefKey must reject ${JSON.stringify(badKey)}`);
    }
    for (const goodKey of ['ref_smiling', 'ref_sulky', 'ref_custom-1']) {
        assert.equal(isSafeAltRefKey(goodKey), true, `isSafeAltRefKey must accept ${JSON.stringify(goodKey)}`);
    }
    const guardedSlots = resolveExpressionSlots(
        [
            { id: 'bad1', altRefKey: '__proto__', matchPattern: '\\bfoo\\b' },
            { id: 'bad2', altRefKey: 'constructor', matchPattern: '\\bfoo\\b' },
            { id: 'bad3', altRefKey: 'path', matchPattern: '\\bfoo\\b' },
            { id: 'bad4', altRefKey: '"><svg>', matchPattern: '\\bfoo\\b' },
        ],
        [
            { key: 'constructor', label: 'Bad', words: ['foo'] },
            { key: 'path', label: 'BadPath', words: ['foo'] },
        ],
    );
    assert.equal(guardedSlots.some(s => ['__proto__', 'constructor', 'path', '"><svg>'].includes(s.key)), false);

    // Alias 'toString' / 'constructor' never hits Object.prototype in resolveScenePortraitRefs
    const protoAliasCheck = resolveScenePortraitRefs(
        'Mira stands quietly.',
        [{
            name: 'Mira',
            url: 'user/images/mira.jpg',
            contextAliases: ['constructor', 'toString'],
            posePortraits: { ref_custom: { url: 'user/images/mira_bad.jpg' } },
        }],
        [{ id: 'native', altRefKey: 'ref_custom', matchPattern: '\\bnative\\b' }],
    );
    assert.equal(protoAliasCheck[0].matchedPose, undefined, 'ctxMap must not read Object.prototype.toString/constructor');
});

test('injectInChatPrompts: depth, role order, joining, Continue, lore and newest-first indices', () => {
    const chat = ['one', 'two', 'three'].map((mes, i) => ({ name: 'N', is_user: i % 2 === 1, mes }));
    const run = (notes, { cont = false, lore = null, list = chat } = {}) => {
        const out = injectInChatPrompts(list, notes, cont, lore, { user: 'Ben', char: 'Narrator' });
        return { text: out.messages.map(m => m.mes), indices: out.injectedIndices, messages: out.messages };
    };
    const note = (key, depth, role, value, extra = {}) => ({ key, depth, role, value, ...extra });

    assert.deepEqual(run([note('a', 0, 0, 'S')]).text, ['one', 'two', 'three', 'S']);
    assert.deepEqual(run([note('a', 1, 0, 'S')]).text, ['one', 'two', 'S', 'three']);
    assert.deepEqual(run([note('a', 99, 0, 'S')]).text, ['S', 'one', 'two', 'three']);
    assert.deepEqual(run([note('a', 0, 0, 'S'), note('b', 1, 0, 'T')], { cont: true }).text, ['one', 'two', 'T', 'S', 'three'], 'Continue keeps the last message last');

    // Same depth: lore, assistant, user, system. Indices run by depth, newest first.
    const mixed = run(
        [note('s', 1, 0, 'S'), note('u', 1, 1, 'U'), note('c', 1, 2, 'A'), note('z', 2, 0, 'Z')],
        { lore: { entries: ['L1', 'L2'], depth: 1, heading: 'H' } },
    );
    assert.deepEqual(mixed.text, ['one', 'Z', 'two', 'H\nL1\nL2', 'A', 'U', 'S', 'three']);
    assert.deepEqual(mixed.indices, [1, 2, 3, 4, 6]);
    assert.deepEqual(mixed.messages[5], { name: 'Ben', is_user: true, is_narrator: false, mes: 'U' });

    // Same depth and role: sorted by key, newline-joined, leading space trimmed, dynamic if any part was.
    const joined = run([note('b', 1, 0, 'second '), note('a', 1, 0, '\n first', { dynamic: true })]);
    assert.deepEqual(joined.messages[2], { name: '', is_user: false, is_narrator: true, mes: 'first\nsecond ', is_dynamic: true });

    assert.deepEqual(run([note('a', -1, 0, 'x'), note('b', 1.5, 0, 'x'), note('c', 1, 7, 'x'), note('d', 1, 0, ''), note('e', 1, 0, '   \n\t')]).indices, []);
    assert.deepEqual(run([], { lore: { entries: ['L'], depth: -1, heading: 'H' } }).indices, [], 'negative inlineLore depth is ignored');
    assert.deepEqual(run([], { lore: { entries: ['L'], depth: 1.5, heading: 'H' } }).indices, [], 'fractional inlineLore depth is ignored');
    assert.deepEqual(run([], { lore: { entries: ['L', '', 'M'], depth: 0, heading: 'H' }, cont: true }).text, ['one', 'two', 'H\nL\nM', 'three'], 'Continue clamps depth-0 inlineLore before the last message and skips empty entries');
    assert.deepEqual(mixed.messages[4], { name: 'Narrator', is_user: false, is_narrator: false, mes: 'A' });
    assert.deepEqual(run([note('a', 0, 0, 'S')], { cont: true, list: [] }).text, ['S']);
    assert.equal(chat.length, 3, 'the input chat is not modified');
});

test('Overused-phrase detection keeps real tics and ignores story nouns that only start like one', () => {
    const flagged = (line) => overusedPhrases([line, line, line]).map(x => x.text).join(' | ');
    for (const word of ['human', 'humble', 'humid', 'grimoire', 'grime', 'grimy', 'gazebo', 'gentleman', 'tightrope']) {
        assert.equal(flagged(`The ${word}.`), '', word);
    }
    for (const word of ['humming', 'trembling', 'softened', 'grimly', 'grimmest', 'desperation', 'breathless', 'breathlessness', 'tightness', 'gentle', 'heavy', 'whispers', 'silence', 'piercing', 'frantically', 'grimaced', 'rigidity']) {
        assert.equal(flagged(`The ${word}.`), word, word);
    }
});

test('Memory replies have room for a full block, because a cut-off reply loses the whole memory', () => {
    const block = JSON.stringify({
        title: 'Fire at the Night Ferry',
        memory: 'Mara confronted Tomas on the night ferry after finding the ledger, and he admitted selling the harbor route to Captain Oren. A lantern fell and burned her left forearm before the traveler smothered the flames. Tomas handed over the brass key and begged them to keep the sale from her brother Ilya.',
        keys: ['Mara', 'Tomas', 'Captain Oren', 'brass key', 'ledger', 'night ferry'],
        arc: 'The betrayal of the harbor route came out, leaving Mara hurt and the traveler holding a secret from Ilya.',
        changes: Array.from({ length: 8 }, () => ({ subject: 'Captain Oren', field: 'belief', topic: 'brass key', value: 'thinks Tomas still carries the brass key, because Tomas told him so' })),
    });
    const evidence = 'You, Mara, Tomas, Captain Oren and Ilya. The brass key and the ledger on the night ferry.';
    assert.ok(readContinuity(block, evidence, parseMemoryOutput).text.startsWith('Mara confronted'));
    assert.equal(readContinuity(block.slice(0, -20), evidence, parseMemoryOutput).text, '');
    assert.ok(block.length / 3 < MEMORY_REPLY_TOKENS, 'must fit even at a pessimistic 3 characters per token');
});

test('Short spoken lines: serious ones may get a fuller reply, and brevity is always the closing clause', () => {
    const finalFor = (mes, opts = {}) => buildDepartPromptBlocks({
        chat: [{ is_user: false, mes: 'Mara sets the glass down.' }, { is_user: true, mes }],
        generationType: 'normal',
        ...opts,
    }).finalInstruction;
    for (const qwen4 of [false, true]) {
        for (const mes of ['> You say "Did you kill him?"', '> You say flirtatiously, "Nice hat."']) {
            const text = finalFor(mes, { qwen4 });
            assert.ok(text.endsWith(`${BRIEF_WEIGHT}]`), `qwen4=${qwen4} ${mes}`);
            assert.match(text, /with any speech in direct quotes/);
        }
    }
    assert.ok(BRIEF_WEIGHT.endsWith('one or two brief sentences.'));
    for (const length of ['short', 'medium', 'long']) {
        assert.equal(finalFor('> You say "Did you kill him?"', { settings: { length } }).includes(BRIEF_WEIGHT), false, `${length} is unchanged`);
    }
});

test('Steady-window fixes: rawSummary exposure, bounded lag pin, prompt-routes windowStats & no false jumped, and depth <= 4 dynamic injections', async () => {
    const express = (await import('express')).default;
    const { registerPromptRoutes } = await import('../server/routes/prompt-routes.mjs');

    // 1. buildDepartPromptBlocks exposes rawSummary matching rendered Turn-0 summary
    const chat = Array.from({ length: 24 }, (_, i) => ({
        is_user: i % 2 === 1,
        mes: `Passage ${i}: Rain falls across the harbour stone pier near lantern ${i}.`,
    }));
    const metaWithSummary = {
        continuityVersion: 1,
        storySummary: 'Older events summarized from earlier scenes.',
        memories: [{ id: 'm0', from: 0, to: 9, text: 'You arrived at the pier.', arc: 'Arrived at the pier.' }],
    };
    const blocksStart0 = buildDepartPromptBlocks({ chat, meta: metaWithSummary, windowStart: 0, steadyPin: null });
    assert.equal(blocksStart0.rawSummary, '', 'windowStart=0 renders no [Story so far] so rawSummary must be empty');
    assert.equal(blocksStart0.summary, '');

    const blocksPinned = buildDepartPromptBlocks({
        chat,
        meta: { ...metaWithSummary, promptSummary: 'Pinned recap line.' },
        windowStart: 10,
        steadyPin: 10,
    });
    assert.equal(blocksPinned.rawSummary, 'Pinned recap line.');
    assert.equal(blocksPinned.summary, '[Story so far]\nPinned recap line.');

    // 2. resolveSteadyWindow keeps pin during memory lag ONLY within min(contextBudget + STORY_BUFFER, effectiveNCtx - maxTokens - tokenPadding)
    const lagBase = {
        chat,
        meta: { ...metaWithSummary, windowPin: 8 },
        windowStats: { start: 8, tokens: 20000, charsPerToken: 4, lastIndex: chat.length - 1 },
        contextBudget: 20480,
        baseBudget: 16384,
        maxTokens: 500,
        tokenPadding: 64,
        memorizedThrough: 5, // lags behind nextStart - 1
    };
    const keptPin = resolveSteadyWindow({ ...lagBase, effectiveNCtx: 32768 });
    assert.equal(keptPin.pin, 8, 'must keep existing pin while projected <= min(contextBudget + STORY_BUFFER, effectiveNCtx - maxTokens - tokenPadding)');

    const overflowNCtx = resolveSteadyWindow({ ...lagBase, effectiveNCtx: 20400 }); // 20400 - 500 - 64 = 19836 < 20000
    assert.equal(overflowNCtx.pin, null, 'must reset pin when projected would overflow effectiveNCtx - maxTokens - tokenPadding');

    const overflowBuffer = resolveSteadyWindow({
        ...lagBase,
        windowStats: { start: 8, tokens: 20480 + STORY_BUFFER + 100, charsPerToken: 4, lastIndex: chat.length - 1 },
        effectiveNCtx: 65536,
    });
    assert.equal(overflowBuffer.pin, null, 'must reset pin when projected exceeds contextBudget + STORY_BUFFER');

    // 3. prompt-routes: windowStats.summary uses blocks.rawSummary (empty at windowStart=0) and /pre-read never returns jumped:true when !pre?.params
    const promptStore = new Map();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { handle: 'admin', role: 'admin', directories: { root: '', chats: '', worlds: '' } };
        next();
    });
    const fakeRelay = {
        backend: 'koboldcpp',
        promptCache: {
            put(entry) {
                const tokId = `pt-${promptStore.size + 1}`;
                promptStore.set(tokId, entry);
                return tokId;
            },
            get(tokId) { return promptStore.get(tokId) || null; },
        },
        engine: {
            capabilities: { backend: 'koboldcpp', canSwitch: true },
            complete: async () => ({ ok: true, status: 200, text: async () => '{}', drain() {} }),
        },
    };
    const routeProxy = { post(p, optsOrFn, maybeFn) { app.post(p, typeof optsOrFn === 'function' ? optsOrFn : maybeFn); } };
    registerPromptRoutes(routeProxy, { tokenizer: tok, getRelay: () => fakeRelay });
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
        const bpRes = await fetch(`${base}/depart/build-prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Guide.png',
                file: 'Harbour',
                chat,
                chatMetadata: { depart: metaWithSummary },
                modelName: 'glistening-gem-31b-v2.2.gguf',
                usePromptToken: true,
            }),
        });
        assert.equal(bpRes.status, 200);
        const bpJson = await bpRes.json();
        assert.equal(bpJson.windowStats.summary, '', 'windowStats.summary must record rendered rawSummary (empty at start=0), not storySummary');

        // Force a pre-read jump where jumpPrefix cannot match (short prompt < 2000 chars -> buildPreReadRequest returns null)
        promptStore.set('pt-short', { prompt: 'short prompt', stablePrefixEnd: null });
        const preRes = await fetch(`${base}/depart/pre-read`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Guide.png',
                file: 'Harbour',
                promptToken: 'pt-short',
                nextWindowJump: { messages: [], nextIndex: 4, lastIndex: 8, oldSummary: '', newSummary: 'Recap.' },
            }),
        });
        assert.equal(preRes.status, 204, '/depart/pre-read must return 204 (never jumped:true) when !pre?.params');
    } finally {
        await new Promise((r) => srv.close(r));
    }

    // 4. depth <= 4 Author's Note and WI depth cards are marked dynamic:true so stablePrefixMsgCount stops before them
    const shortChat = Array.from({ length: 10 }, (_, i) => ({
        is_user: i % 2 === 1,
        mes: `Turn ${i}: Walking down pier lane ${i} with Eva.`,
    }));
    const depthBook = (depth) => ({
        entries: {
            1: { uid: 1, comment: 'DepthNote', order: 100, constant: true, position: WI_POSITION.atDepth, depth, role: 0, content: 'DEPTH_CARD_NOTE' },
        },
    });
    const shallowNote = await buildStoryRequest({
        chat: shortChat,
        chatMetadata: { note_prompt: 'Keep tension tight.', note_depth: 4, depart: {} },
        character: { name: 'Narrator' },
        user: 'Alex',
        apiType: 'remote-api',
        modelName: 'claude-sonnet-4-6',
        settings: { memoryEnabled: false },
        countTokens,
    });
    const deepNote = await buildStoryRequest({
        chat: shortChat,
        chatMetadata: { note_prompt: 'Keep tension tight.', note_depth: 6, depart: {} },
        character: { name: 'Narrator' },
        user: 'Alex',
        apiType: 'remote-api',
        modelName: 'claude-sonnet-4-6',
        settings: { memoryEnabled: false },
        countTokens,
    });
    const shallowNoteIdx = shallowNote.messages.findIndex(m => m.content.includes('Keep tension tight.'));
    const deepNoteIdx = deepNote.messages.findIndex(m => m.content.includes('Keep tension tight.'));
    assert.ok(shallowNoteIdx >= 0 && shallowNote.stablePrefixMsgCount <= shallowNoteIdx, 'depth <= 4 Author Note must stop stablePrefixMsgCount before it');
    assert.ok(deepNoteIdx >= 0 && deepNote.stablePrefixMsgCount > deepNoteIdx, 'depth > 4 Author Note remains in stable prefix');

    const shallowCard = await buildStoryRequest({
        chat: shortChat,
        chatMetadata: { book: 'DepthBook', depart: {} },
        books: { chatBook: 'DepthBook', loadBook: () => depthBook(2) },
        character: { name: 'Narrator' },
        user: 'Alex',
        apiType: 'remote-api',
        modelName: 'claude-sonnet-4-6',
        settings: { memoryEnabled: false },
        countTokens,
    });
    const deepCard = await buildStoryRequest({
        chat: shortChat,
        chatMetadata: { book: 'DepthBook', depart: {} },
        books: { chatBook: 'DepthBook', loadBook: () => depthBook(6) },
        character: { name: 'Narrator' },
        user: 'Alex',
        apiType: 'remote-api',
        modelName: 'claude-sonnet-4-6',
        settings: { memoryEnabled: false },
        countTokens,
    });
    const shallowCardIdx = shallowCard.messages.findIndex(m => m.content.includes('DEPTH_CARD_NOTE'));
    const deepCardIdx = deepCard.messages.findIndex(m => m.content.includes('DEPTH_CARD_NOTE'));
    assert.ok(shallowCardIdx >= 0 && shallowCard.stablePrefixMsgCount <= shallowCardIdx, 'depth <= 4 Story Card must stop stablePrefixMsgCount before it');
    assert.ok(deepCardIdx >= 0 && deepCard.stablePrefixMsgCount > deepCardIdx, 'depth > 4 Story Card remains in stable prefix');
});

test('Wave 1 T1-1: reopened long story with windowPin grown into STORY_BUFFER keeps Turn 1 and Turn 2 prefix identical', async () => {
    const countTokens = (s) => Math.ceil(String(s || '').length / 4);
    const chunkText = 'Lantern light flickers across the harbor stones as distant gulls wheel above the tide. '.repeat(8); // ~170 tokens
    const chat = Array.from({ length: 160 }, (_, i) => ({
        is_user: i % 2 === 1,
        mes: `Passage ${i}: ${chunkText}`,
    }));
    // Pin set near where history sits inside STORY_BUFFER (> baseBudget 19980, < contextBudget + STORY_BUFFER ~24076)
    const pin = 40;
    const baseOpts = {
        chatMetadata: { depart: { windowPin: pin, promptSummary: 'Summary of earlier chapters.' } },
        character: { name: 'Narrator' },
        user: 'Alex',
        maxContext: 20480,
        maxTokens: 500,
        extraHistory: 0,
        nCtx: 32768,
        apiType: 'koboldcpp',
        modelName: 'gemma-4-31b',
        settings: { steadyWindow: true, memoryEnabled: true },
        memorizedThrough: 100,
        countTokens,
    };
    const turn1 = await buildStoryRequest({ ...baseOpts, chat });
    const turn2 = await buildStoryRequest({
        ...baseOpts,
        chat: [...chat, { is_user: false, mes: 'The harbor bell tolls once in the fog.' }, { is_user: true, mes: '> You look toward the pier.' }],
        windowStats: { start: turn1.steady.start, tokens: turn1.fittedTokens, budget: 20480 - 500, baseBudget: 20480 - 500, lastIndex: chat.length - 1 },
    });
    assert.equal(turn1.steady.start, pin, 'Turn 1 must start at windowPin rather than trimming to baseBudget');
    assert.equal(turn2.steady.start, pin, 'Turn 2 must preserve the exact same start index');
    const prefixCheckLen = Math.min(turn1.stablePrefixEnd || 0, turn2.stablePrefixEnd || 0);
    assert.ok(prefixCheckLen > 5000, 'Both turns must share a large stable prefix');
    assert.equal(
        turn2.params.prompt.slice(0, prefixCheckLen),
        turn1.params.prompt.slice(0, prefixCheckLen),
        'Turn 2 must NOT re-insert dropped pinned passages and bust Turn 1 KV cache',
    );
});

test('Wave 2 T2-1 & T2-7: swipe prompt byte-parity (old reply vs empty slot) and default kvMinTokens 512', async () => {
    const { detectModelCapabilities } = await import('../shared/lib/model-capabilities.js');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');

    // 1. T2-1: swipe produces byte-identical prompt & params whether trailing message has old reply text or ''
    const countTokens = (s) => Math.ceil(String(s || '').length / 4);
    const sharedPrefix = [
        { is_user: false, mes: 'Fog drapes the harbor pilings while the bell buoy tolls softly.' },
        { is_user: true, mes: '> You say "Did the courier arrive?"' },
    ];
    const book = {
        entries: {
            1: { uid: 1, comment: 'Courier', key: ['courier'], content: 'Carries a waxed leather satchel.' },
        },
    };
    const common = {
        chatMetadata: { book: 'HarborBook', depart: { title: 'Harbor' } },
        books: { chatBook: 'HarborBook', loadBook: () => book },
        character: { name: 'Narrator' },
        user: 'Alex',
        generationType: 'swipe',
        apiType: 'koboldcpp',
        modelName: 'gemma-4-31b',
        retryNote: 'Make the watchman more suspicious.',
        countTokens,
    };
    const fromAuthoritativeDisk = await buildStoryRequest({
        ...common,
        chat: [...sharedPrefix, { is_user: false, mes: 'Old narrator reply that should be popped during swipe.' }],
    });
    const fromClientEmptySlot = await buildStoryRequest({
        ...common,
        chat: [...sharedPrefix, { is_user: false, mes: '' }],
    });
    assert.equal(fromAuthoritativeDisk.params.prompt, fromClientEmptySlot.params.prompt, 'T2-1: swipe prompt must be byte-identical whether trailing reply has old text or empty slot');
    assert.deepEqual(fromAuthoritativeDisk.params, fromClientEmptySlot.params);

    // 2. T2-7: default kvMinTokens is 512 in both model-capabilities.js and model-profiles.json
    const caps = detectModelCapabilities({ modelName: 'gemma-4-31b' });
    assert.equal(caps.kvMinTokens, 512, 'T2-7: default kvMinTokens must be 512');
    const profPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/relay/model-profiles.json');
    const prof = JSON.parse(fs.readFileSync(profPath, 'utf8'));
    assert.equal(prof.defaults.kvMinTokens, 512, 'T2-7: model-profiles.json default kvMinTokens must be 512');
});

test('Wave 3 T3-1: inlineLore defaults on for Remote API, Qwen 4, Llama 3, Mistral, ChatML, and covers WI_POSITION.after while preserving Turn 0 cache stability', async () => {
    const { detectModelCapabilities } = await import('../shared/lib/model-capabilities.js');

    // 1. All model families default inlineLore: true; explicit profile opt-out still works
    for (const name of ['gemma-4-31b', 'qwen3.5-35b-a3b', 'llama-3.3-70b-instruct', 'mistral-small-24b', 'chatml-custom-12b']) {
        assert.equal(detectModelCapabilities({ modelName: name }).inlineLore, true, `T3-1: ${name} must default inlineLore to true`);
    }
    const optOut = detectModelCapabilities({
        modelName: 'qwen3.5-35b-a3b',
        profiles: { models: [{ match: 'qwen3.5', inlineLore: false }] },
    });
    assert.equal(optOut.inlineLore, false, 'T3-1: per-model profile inlineLore: false opt-out must still work');

    // 2. Non-constant before & after cards route into inlineLore on Remote API and Qwen 4 -> Turn 0 stays byte-identical!
    const countTokens = (s) => Math.ceil(String(s || '').length / 4);
    const book = {
        entries: {
            1: { uid: 1, comment: 'Law', order: 200, constant: true, position: WI_POSITION.before, content: 'CONST_BEFORE_LAW' },
            2: { uid: 2, comment: 'Harbor', order: 180, constant: true, position: WI_POSITION.after, content: 'CONST_AFTER_HARBOR' },
            3: { uid: 3, comment: 'Eva', depart_type: 'character', order: 100, position: WI_POSITION.before, key: ['lantern'], content: 'DYNAMIC_BEFORE_EVA' },
            4: { uid: 4, comment: 'Bram', depart_type: 'character', order: 90, position: WI_POSITION.after, key: ['lantern'], content: 'DYNAMIC_AFTER_BRAM' },
        },
    };
    const quietChat = Array.from({ length: 14 }, (_, i) => ({
        is_user: i % 2 === 1,
        mes: `Turn ${i}: Rain falls steadily across the stone steps.`,
    }));
    const triggeredChat = [
        ...quietChat.slice(0, -1),
        { is_user: true, mes: '> You raise the brass lantern toward the arch.' },
    ];
    for (const cfg of [
        { apiType: 'remote-api', modelName: 'claude-sonnet-4-6' },
        { apiType: 'koboldcpp', modelName: 'qwen3.5-35b-a3b' },
        { apiType: 'koboldcpp', modelName: 'llama-3.3-70b-instruct' },
    ]) {
        const common = {
            chatMetadata: { book: 'T31Book', depart: { title: 'T31' } },
            books: { chatBook: 'T31Book', loadBook: () => book },
            character: { name: 'Narrator' },
            user: 'Alex',
            ...cfg,
            settings: { steadyWindow: true, memoryEnabled: true, stableCards: true },
            countTokens,
        };
        const rQuiet = await buildStoryRequest({ ...common, chat: quietChat });
        const rTrig = await buildStoryRequest({ ...common, chat: triggeredChat });
        assert.equal(rTrig.wi.inlineLore.entries.length, 2, `T3-1 (${cfg.modelName}): both before and after dynamic cards must route into inlineLore`);
        assert.equal(rTrig.wi.worldInfoBefore.includes('DYNAMIC_BEFORE_EVA'), false);
        assert.equal(rTrig.wi.worldInfoAfter.includes('DYNAMIC_AFTER_BRAM'), false);
        assert.equal(rTrig.wi.worldInfoBefore.includes('CONST_BEFORE_LAW'), true);
        assert.equal(rTrig.wi.worldInfoAfter.includes('CONST_AFTER_HARBOR'), true);
        if (cfg.apiType === 'remote-api') {
            assert.equal(rTrig.params.system, rQuiet.params.system, 'T3-1: Remote API system prompt must stay byte-identical when dynamic cards trigger');
        } else {
            const firstTurnQuiet = rQuiet.prompt.split('\n')[0];
            const firstTurnTrig = rTrig.prompt.split('\n')[0];
            assert.equal(firstTurnTrig, firstTurnQuiet);
            assert.equal(rTrig.wi.worldInfoBefore, rQuiet.wi.worldInfoBefore, `T3-1 (${cfg.modelName}): Turn 0 worldInfoBefore must stay identical`);
            assert.equal(rTrig.wi.worldInfoAfter, rQuiet.wi.worldInfoAfter, `T3-1 (${cfg.modelName}): Turn 0 worldInfoAfter must stay identical`);
        }
    }

    // Qwen 4 helper requests include the Reasoning effort off header when skipThinking is true
    const qwen4Helper = buildRawRequest({
        systemPrompt: 'Return JSON.',
        prompt: 'Extract facts.',
        modelName: 'qwen4-35b-a3b.gguf',
        skipThinking: true,
    });
    assert.ok(
        qwen4Helper.prompt.startsWith('<|im_start|>system\nReasoning effort is set to off.<|im_end|>\n'),
        'buildRawRequest on Qwen 4 must emit the Reasoning effort off header when skipThinking is true',
    );
});
