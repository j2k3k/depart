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
    REPLY_TOKENS,
    BANK_HEADING,
    SAMPLER_PRESETS,
    FAITHFUL_SAMPLERS,
    WINDOW_PRESETS,
    STORY_BUFFER,
} from '../shared/prompt-builder.mjs';
import { WI_POSITION } from '../shared/story-cards.mjs';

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
        'GLOBAL_LORE_ITEM\nSharp-eyed cartographer.\nFixed facts about Eva: Speaks with a crisp English accent.\nHow Eva always looks: Dark coat, brass compass at her belt.\nNo lantern may burn after the curfew bell.',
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
    const { overusedPhrases } = await import('../shared/lib/text.js');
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
