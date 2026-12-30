/**
 * Pure zero-import prompt constants, sampler presets, window presets,
 * Say tones, merged Exchange vibes, and Qwen4 profile choices.
 *
 * Safe for the browser PWA to import directly without pulling in prompt-builder,
 * story-cards, or model-capabilities.
 */

export const BANK_HEADING = "[Earlier in the story, for reference (don't retell it)]";
export const FRESH_WORDING = 'Lately overused, so find fresh wording (or leave them out):';
export const STORY_BUFFER = 4096;

export const LENGTHS = {
    auto: 'Match the scale of this turn: keep quick banter snappy and let bigger scenes unfold naturally across one or two paragraphs.',
    short: 'Keep each turn concise: one paragraph, about 40 to 80 words unless the player directs a multi-speaker exchange.',
    medium: 'Write one or two full paragraphs per turn, about 90 to 170 words in total.',
    long: 'Write two to four rich paragraphs per turn, about 180 to 340 words in total.',
};

export const DEFAULT_RULES = `[How this story works]
Narrate an interactive story in second person, present tense. The player is "you". Write the scene itself.
- A turn beginning with ">" gives the player's action or attempt. Follow their method and show its consequences. A quoted line has already been spoken. Respond to it once.
- A passage supplied as Story is true. Continue from where it leaves off. When the player summarizes themselves speaking or having a conversation, play out what they asked to say in direct quotes.
- [Direction: ...] and [Story Event: ...] are stage directions. Follow the intent and limits silently. A request to write both sides applies only to that exchange.
- With no new player turn, let the world or another character act. All new player choices, actions, feelings and words belong to the player.
- Respect the Plot Essentials and the last physical state of the scene. Let each present character pursue their own aims, even in conflict, using only what they know or believe. A mention alone puts nobody in the scene. Let time pass implicitly unless the player asks or an established event is due.
- Favor plain, specific speech. People with shared history leave things unsaid. Give them different rhythms and reasons for speaking. Let a joke, a hurt or a question land without explaining it.
- Use precise, literal details. Avoid decorative comparisons, grand pronouncements and repeated gestures. Finish inside the scene, without summing up, listing options or asking "What do you do?"`;

export const LENGTH_WORDS = {
    auto: 'about 80 to 160 words',
    short: 'about 40 to 80 words (one paragraph)',
    medium: 'one or two paragraphs, about 90 to 170 words',
    long: 'two to four paragraphs, about 180 to 340 words',
};

export const LENGTH_HINTS = Object.freeze({
    auto: 'Quick banter stays snappy; bigger moves expand naturally.',
    short: 'Concise beats — 1 paragraph (~40–80 words).',
    medium: 'Balanced scenes — 1–2 paragraphs (~90–170 words).',
    long: 'Rich passages — 2–4 paragraphs (~180–340 words).',
});

export const STYLE_GUARD = 'Write in varied, flowing sentences. Let the words and actions speak for themselves.';
export const QUICK_EXCHANGE = 'Match the scale of this turn. Let a quick exchange be quick. Stop when the player has something to respond to.';
/** A short line can still carry weight. Brevity comes last because local models follow the final clause most closely. */
export const BRIEF_WEIGHT = 'If the player accused, confessed, declared love, threatened or broke bad news, the listener may take a brief beat before a fuller reply (one short paragraph); anything lighter gets one or two brief sentences.';
export const BRIEF_REPLY = `Give the listener’s immediate reply, with any speech in direct quotes. Respond to the specific question or remark in their own idiom. No new plot beat or recap. ${BRIEF_WEIGHT}`;

export const EXCHANGE_VIBES = Object.freeze([
    Object.freeze({ key: 'natural', label: 'Natural',   guide: '' }),
    Object.freeze({ key: 'banter',  label: 'Banter',    guide: 'Trade dry, affectionate wit about something just said.' }),
    Object.freeze({ key: 'spark',   label: 'Slow burn', guide: 'Let mutual attraction emerge through subtext only if reciprocated.' }),
    Object.freeze({ key: 'open',    label: 'Open up',   guide: 'Give the other person room to share one guarded feeling.' }),
    Object.freeze({ key: 'push',    label: 'Push back', guide: 'Let the other person challenge one assumption in character.' }),
    Object.freeze({ key: 'peace',   label: 'Truce',     guide: 'Find one small point of agreement without forcing forgiveness.' }),
]);

export const SAY_TONES = Object.freeze([
    // Core everyday tones (shown by default alongside Natural)
    Object.freeze({ key: 'flirty',  label: 'Flirty',    lead: 'say flirtatiously,', tier: 'core', voice: 'style',    guide: 'The player spoke flirtatiously, with playful warmth or charm.' }),
    Object.freeze({ key: 'playful', label: 'Playful',   lead: 'say playfully,',     tier: 'core', voice: 'style',    guide: 'The player spoke playfully, teasing or light-hearted.' }),
    Object.freeze({ key: 'whisper', label: 'Whisper',   lead: 'whisper,',           tier: 'core', voice: 'style',    guide: 'The player whispered that line softly or confidentially.' }),
    Object.freeze({ key: 'scowl',   label: 'Scowling',  lead: 'say with a scowl,',  tier: 'core', voice: 'style',    guide: 'The player spoke with a scowl—sharp, irritated, or glaring.' }),
    Object.freeze({ key: 'yell',    label: 'Yelling',   lead: 'yell,',              tier: 'core', voice: 'delivery', exclaim: true, guide: 'The player shouted that line. React to its force.' }),
    Object.freeze({ key: 'beg',     label: 'Pleading',  lead: 'plead,',             tier: 'core', voice: 'delivery', guide: 'The player pleaded. The listener may still refuse.' }),
    Object.freeze({ key: 'cry',     label: 'Tearful',   lead: 'say through tears,', tier: 'core', voice: 'delivery', guide: 'The player spoke through tears, trying to stay composed.' }),
    // Dramatic tones (revealed via More ▸ — preserves 100% TTS delivery parity)
    Object.freeze({ key: 'scream',  label: 'Screaming', lead: 'scream,',            tier: 'more', voice: 'delivery', exclaim: true, guide: 'The player screamed that line. React to the alarm.' }),
    Object.freeze({ key: 'pain',    label: 'Pained',    lead: 'say through pain,',  tier: 'more', voice: 'delivery', guide: 'The player spoke through pain. Do not invent its cause.' }),
    Object.freeze({ key: 'gasp',    label: 'Gasping',   lead: 'gasp,',              tier: 'more', voice: 'delivery', guide: 'The player barely got those words out between breaths.' }),
    Object.freeze({ key: 'whine',   label: 'Whining',   lead: 'whine,',             tier: 'more', voice: 'delivery', guide: 'The player drew out that line in a plaintive whine.' }),
    Object.freeze({ key: 'sob',     label: 'Sobbing',   lead: 'sob,',               tier: 'more', voice: 'delivery', guide: 'The player broke down sobbing as they spoke.' }),
]);

export const DELIVERY_KEYS = Object.freeze(SAY_TONES.filter(t => t.voice === 'delivery').map(t => t.key));
export const VOICE_STYLE_KEYS = Object.freeze(SAY_TONES.filter(t => t.voice).map(t => t.key));

export const SAMPLER_PRESETS = {
    focused: {
        label: 'Focused',
        values: { temp: 0.75, top_p: 0.92, top_k: 0, min_p: 0.05, rep_pen: 1.05, presence_pen: 0, dry_multiplier: 0.6, dry_allowed_length: 3, xtc_probability: 0, xtc_threshold: 0.1 },
    },
    balanced: {
        label: 'Balanced',
        values: { temp: 0.9, top_p: 0.95, top_k: 0, min_p: 0.05, rep_pen: 1.03, presence_pen: 0, dry_multiplier: 0.8, dry_allowed_length: 2, xtc_probability: 0, xtc_threshold: 0.1 },
    },
    creative: {
        label: 'Creative',
        values: { temp: 1.0, top_p: 1.0, top_k: 0, min_p: 0.08, rep_pen: 1.0, presence_pen: 0, dry_multiplier: 0.8, dry_allowed_length: 2, xtc_probability: 0.15, xtc_threshold: 0.1 },
    },
};

export const FAITHFUL_SAMPLERS = {
    temperature: 0.6, top_p: 0.95, min_p: 0.05, top_k: 0,
    repetition_penalty: 1, rep_pen: 1, repeat_penalty: 1, frequency_penalty: 0, presence_penalty: 0,
    dry_multiplier: 0, xtc_probability: 0,
};

export const QWEN4_PROFILES = Object.freeze({
    default: { label: 'Native (auto)' },
    moderate: { label: 'Native + Moderate samplers' },
    official: { label: 'Native + Official samplers' },
    standard: { label: 'Standard ChatML' },
});

export const REPLY_TOKENS = { auto: 550, short: 300, medium: 550, long: 950 };

export const WINDOW_PRESETS = {
    full: { label: 'Full', tokens: 32768 },
    standard: { label: 'Standard', tokens: 20480 },
    short: { label: 'Short', tokens: 15360 },
};

export const ROLE = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
