/**
 * Shared vocal-trait catalog, genre narrator presets, delivery slots, Qwen3-TTS
 * language list, and OpenAI/Kokoro voice metadata (zero DOM or Node dependencies).
 */
export const VOICE_TRAITS = Object.freeze({
    accent: Object.freeze([
        'neutral', 'southern English', 'northern English', 'London', 'Scottish', 'Welsh', 'Irish',
        'American', 'Australian', 'Canadian', 'Indian', 'New Zealand',
        'American Southern', 'New York', 'Latin American', 'French', 'German', 'Italian',
        'Spanish', 'Eastern European', 'Japanese', 'Korean', 'Chinese', 'African',
    ]),
    age: Object.freeze(['young adult', 'very young child', 'child', 'teenager', 'adult', 'middle-aged', 'elderly']),
    register: Object.freeze(['androgynous', 'masculine', 'feminine']),
    pitch: Object.freeze(['mid', 'very low', 'low', 'high', 'very high']),
    texture: Object.freeze([
        'clear', 'airy', 'breathy', 'raspy', 'gravelly', 'silky', 'nasal', 'reedy', 'husky', 'cracked',
        'smooth', 'bright', 'smoky', 'resonant', 'honeyed', 'synthetic',
    ]),
    pace: Object.freeze(['conversational', 'measured', 'quick', 'slow', 'hesitant']),
    tone: Object.freeze([
        'natural', 'gentle', 'warm', 'lively', 'stern', 'shy', 'playful', 'earnest', 'reserved', 'wry', 'solemn',
        'flirty', 'teasing', 'cheerful', 'tender', 'aloof', 'deadpan', 'sarcastic', 'cynical',
    ]),
});

export const QWEN_LANGUAGES = Object.freeze([
    Object.freeze({ id: 'english', label: 'English', auditionText: "Good to see you - come on in, the kettle's just boiled. Tell me everything." }),
    Object.freeze({ id: 'japanese', label: 'Japanese', auditionText: 'また戻ってきてくれると思っていたよ。ほら、あの音が聞こえるかい。' }),
    Object.freeze({ id: 'chinese', label: 'Chinese', auditionText: '我就知道你会回来的。听，你听到那个声音了吗，又响起来了。' }),
    Object.freeze({ id: 'korean', label: 'Korean', auditionText: '다시 돌아올 줄 알았어. 잠깐, 저 소리 들려? 또 들리잖아.' }),
    Object.freeze({ id: 'french', label: 'French', auditionText: 'Je savais bien que tu reviendrais. Écoute, tu entends ce bruit là-bas ?' }),
    Object.freeze({ id: 'german', label: 'German', auditionText: 'Ich wusste doch, dass du zurückkommst. Hör mal, hörst du dieses Geräusch wieder?' }),
    Object.freeze({ id: 'spanish', label: 'Spanish', auditionText: 'Sabía que volverías. Escucha con atención, ¿oyes ese sonido otra vez?' }),
    Object.freeze({ id: 'portuguese', label: 'Portuguese', auditionText: 'Eu sabia que você voltaria. Escuta só, está ouvindo aquele som de novo?' }),
    Object.freeze({ id: 'italian', label: 'Italian', auditionText: 'Sapevo che saresti tornato. Ascolta bene, senti di nuovo quel rumore?' }),
    Object.freeze({ id: 'russian', label: 'Russian', auditionText: 'Я так и знал, что ты вернёшься. Послушай, ты снова слышишь этот звук?' }),
]);

export const ALLOWED_QWEN_LANGUAGES = Object.freeze(new Set(QWEN_LANGUAGES.map(l => l.id)));

export function defaultAuditionTextForLanguage(lang = 'english') {
    const clean = String(lang || 'english').trim().toLowerCase();
    const hit = QWEN_LANGUAGES.find(l => l.id === clean);
    return hit ? hit.auditionText : QWEN_LANGUAGES[0].auditionText;
}

export const NARRATOR_PRESETS = Object.freeze([
    Object.freeze({
        id: 'classic-literary',
        label: 'Classic Literary',
        summary: 'Warm northern-English baritone storyteller (Default)',
        seed: 9125,
        traits: Object.freeze({ accent: 'northern English', age: 'middle-aged', register: 'masculine', pitch: 'low', texture: 'clear', pace: 'measured', tone: 'solemn' }),
        instruct: 'A mature English reader with a dark, rounded baritone, slight northern English accent and quiet warmth. Intimate classic ghost story narration. A little rise on telling details, a measured pause, then softly falling phrases with crisp final consonants.',
        openaiVoice: 'bm_george',
        openaiSpeed: 0.96,
    }),
    Object.freeze({
        id: 'warm-modern',
        label: 'Warm Modern',
        summary: 'Clear contemporary narrator for drama, romance & slice-of-life',
        seed: 4218,
        traits: Object.freeze({ accent: 'American', age: 'adult', register: 'feminine', pitch: 'mid', texture: 'smooth', pace: 'conversational', tone: 'warm' }),
        instruct: 'A warm, natural contemporary American storyteller with a smooth, expressive midrange voice. Clear modern audiobook pacing, gentle phrasing, and effortless emotional presence. Natural connected speech, clean recording.',
        openaiVoice: 'af_heart',
        openaiSpeed: 1.0,
    }),
    Object.freeze({
        id: 'intimate-close',
        label: 'Intimate / Close',
        summary: 'Soft, close-mic warmth suited for romance & dating sims',
        seed: 7319,
        traits: Object.freeze({ accent: 'American', age: 'young adult', register: 'feminine', pitch: 'mid', texture: 'breathy', pace: 'slow', tone: 'tender' }),
        instruct: 'A close, soft-spoken young adult narrator with a velvety, slightly breathy texture and quiet tenderness. Unhurried, intimate phrasing as if leaning in to share a secret. Natural connected speech, clean recording.',
        openaiVoice: 'af_bella',
        openaiSpeed: 0.94,
    }),
    Object.freeze({
        id: 'bright-light-novel',
        label: 'Light Novel',
        summary: 'Crisp, upbeat pacing for anime, comedy & cozy adventures',
        seed: 5512,
        traits: Object.freeze({ accent: 'neutral', age: 'young adult', register: 'feminine', pitch: 'high', texture: 'bright', pace: 'quick', tone: 'lively' }),
        instruct: 'A bright, crisp young adult narrator with clean articulation and lively, buoyant pacing. Expressive light-novel storytelling energy with light comedic timing. Natural connected speech, clean recording.',
        openaiVoice: 'af_sky',
        openaiSpeed: 1.05,
    }),
    Object.freeze({
        id: 'hardboiled-noir',
        label: 'Hardboiled Noir',
        summary: 'Low, smoky, world-weary voice for mystery & cyberpunk',
        seed: 8841,
        traits: Object.freeze({ accent: 'American', age: 'middle-aged', register: 'masculine', pitch: 'low', texture: 'smoky', pace: 'measured', tone: 'cynical' }),
        instruct: 'A low, smoky middle-aged American narrator with a dry, gravelly undertone and world-weary noir cadence. Deliberate pauses, clipped observations, understated irony. Natural connected speech, clean recording.',
        openaiVoice: 'am_adam',
        openaiSpeed: 0.94,
    }),
    Object.freeze({
        id: 'calm-scifi',
        label: 'Calm Sci-Fi',
        summary: 'Composed, resonant voice for space opera & modern thrillers',
        seed: 6190,
        traits: Object.freeze({ accent: 'neutral', age: 'adult', register: 'masculine', pitch: 'mid', texture: 'resonant', pace: 'measured', tone: 'reserved' }),
        instruct: 'A composed, resonant adult narrator with crisp, studio-clean diction and steady documentary poise. Cool clarity with subtle tension on key details. Natural connected speech, clean recording.',
        openaiVoice: 'am_michael',
        openaiSpeed: 1.0,
    }),
]);

export const NARRATOR_PRESETS_BY_ID = Object.freeze(Object.fromEntries(NARRATOR_PRESETS.map(p => [p.id, p])));

export const VOICE_VIBE_CHIPS = Object.freeze([
    Object.freeze({ id: 'warm', label: 'Warm & friendly', text: 'warm, natural, friendly, conversational pace' }),
    Object.freeze({ id: 'flirty', label: 'Playful / flirty', text: 'teasing, flirty, warm smile in the voice, playful cadence' }),
    Object.freeze({ id: 'shy', label: 'Soft & shy', text: 'soft-spoken, gentle, slightly breathy, hesitant and shy' }),
    Object.freeze({ id: 'aloof', label: 'Cool & aloof', text: 'cool, smooth, deadpan, composed and slightly aloof' }),
    Object.freeze({ id: 'smoky', label: 'Low & smoky', text: 'low, smoky, husky, unhurried with dry charm' }),
    Object.freeze({ id: 'lively', label: 'Bright & lively', text: 'bright, cheerful, energetic, quick expressive pacing' }),
    Object.freeze({ id: 'gruff', label: 'Gruff & weathered', text: 'deep, gravelly, weathered, blunt and grounded' }),
    Object.freeze({ id: 'storyteller', label: 'Crisp storyteller', text: 'clear, articulate, resonant, measured storytelling cadence' }),
]);

const DELIVERY_SLOT_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const FORBIDDEN_SLOT_KEYS = new Set([
    '__proto__', 'prototype', 'constructor', 'tostring', 'valueof',
    'hasownproperty', 'isprototypeof', 'propertyisenumerable', 'tolocalestring',
]);

export function isSafeDeliverySlotKey(key) {
    if (typeof key !== 'string') return false;
    const clean = key.trim();
    return DELIVERY_SLOT_KEY_RE.test(clean)
        && !Object.hasOwn(Object.prototype, clean)
        && !FORBIDDEN_SLOT_KEYS.has(clean.toLowerCase());
}

export const STANDARD_DELIVERY_SLOTS = Object.freeze([
    Object.freeze({
        key: 'whisper',
        label: 'Whisper / Hushed',
        shortLabel: 'Whisper',
        defaultMoodWords: Object.freeze(['whisper', 'whispered', 'whispers', 'whispering', 'murmur', 'murmured', 'hushed', 'under breath', 'quietly', 'sotto voce']),
        instructHint: 'Speaking in a close, hushed, breathy whisper, soft and intimate, keeping voice very low and confidential.',
        designLine: 'Keep your voice down, someone is right outside the door.',
        auditionLine: 'Listen closely, nobody else can hear this right now.',
        openaiSpeedNudge: 0.93,
        openaiMoodHint: 'Speak in a quiet, hushed, close whisper.',
    }),
    Object.freeze({
        key: 'warm',
        label: 'Warm / Flirty',
        shortLabel: 'Warm',
        defaultMoodWords: Object.freeze(['flirty', 'flirt', 'teasing', 'teased', 'playful', 'playfully', 'tender', 'tenderly', 'fondly', 'affectionate', 'softly', 'purred', 'coaxed', 'warmly']),
        instructHint: 'Speaking with warm affection, playful charm, and a gentle smiling cadence, light and inviting.',
        designLine: 'Oh, you really think you can get away with that smile?',
        auditionLine: 'Stay a little longer, I was hoping you would say that.',
        openaiSpeedNudge: 0.97,
        openaiMoodHint: 'Speak warmly, playfully, with affectionate charm.',
    }),
    Object.freeze({
        key: 'angry',
        label: 'Angry / Sharp',
        shortLabel: 'Angry',
        defaultMoodWords: Object.freeze(['angry', 'angrily', 'snapped', 'snaps', 'snarled', 'scowl', 'scowling', 'glared', 'furious', 'barked', 'growled', 'sharply', 'hissed', 'coldly']),
        instructHint: 'Speaking sharply with tense anger, clipped consonants, forceful irritated cadence and biting edge.',
        designLine: 'Stop lying to me and tell me what actually happened.',
        auditionLine: 'Do not test my patience right now, step back.',
        openaiSpeedNudge: 1.06,
        openaiMoodHint: 'Speak sharply with tense irritation and forceful edge.',
    }),
    Object.freeze({
        key: 'tearful',
        label: 'Tearful / Hurt',
        shortLabel: 'Tearful',
        defaultMoodWords: Object.freeze(['tearful', 'tears', 'choked', 'trembling', 'sadly', 'sorrow', 'heartbroken', 'crying', 'wept', 'pleaded', 'voice cracked', 'wavered']),
        instructHint: 'Speaking through quiet tears, voice trembling and fragile with vulnerable emotion, halting breath between phrases.',
        designLine: 'Please, I tried so hard to hold it together for you.',
        auditionLine: 'I did not want it to end like this, not after everything.',
        openaiSpeedNudge: 0.91,
        openaiMoodHint: 'Speak softly with a fragile, tearful, emotionally hurt tone.',
    }),
    Object.freeze({
        key: 'excited',
        label: 'Excited / Amused',
        shortLabel: 'Excited',
        defaultMoodWords: Object.freeze(['excited', 'excitedly', 'laughed', 'laughing', 'chuckled', 'grinned', 'beaming', 'amused', 'delighted', 'thrilled', 'brightened', 'eagerly']),
        instructHint: 'Speaking with bright, buoyant excitement and an amused laugh in the voice, lively and energetic.',
        designLine: 'Wait, are you serious right now? That actually worked!',
        auditionLine: 'Come on, you have to see this before it disappears!',
        openaiSpeedNudge: 1.07,
        openaiMoodHint: 'Speak brightly with lively excitement and amusement.',
    }),
]);

export const STANDARD_DELIVERY_SLOTS_BY_KEY = Object.freeze(
    Object.assign(Object.create(null), Object.fromEntries(STANDARD_DELIVERY_SLOTS.map(s => [s.key, s]))),
);

/**
 * Maps all 12 SAY_TONES and everyday delivery cues onto the 5 built-in Delivery Take slots.
 * Exact custom slot key matches always take precedence over this fallback table.
 */
export const DELIVERY_TO_SLOT = Object.freeze(Object.assign(Object.create(null), {
    whisper: 'whisper',
    shy: 'whisper',
    flirty: 'warm',
    playful: 'warm',
    tender: 'warm',
    warm: 'warm',
    angry: 'angry',
    scowl: 'angry',
    yell: 'angry',
    scream: 'angry',
    cry: 'tearful',
    sob: 'tearful',
    tearful: 'tearful',
    beg: 'tearful',
    whine: 'tearful',
    pain: 'tearful',
    excited: 'excited',
    amused: 'excited',
    gasp: 'excited',
}));

export const VOICE_CATALOG = Object.freeze({
    af_heart: { label: 'Heart — Warm, expressive American female (Recommended)', tone: 'Warm, natural storytelling voice with gentle emotional range.' },
    af_bella: { label: 'Bella — Soft, gentle American female', tone: 'Calm, intimate voice suited for atmospheric or quiet scenes.' },
    af_sky: { label: 'Sky — Bright, lively American female', tone: 'Crisp, upbeat pacing that keeps dialogue feeling energetic.' },
    af_nova: { label: 'Nova — Clear, balanced American female', tone: 'Clean, neutral delivery with steady clarity.' },
    af_nicole: { label: 'Nicole — Breathy, intimate American female', tone: 'Close, soft-spoken voice suited for romance and quiet scenes.' },
    af_sarah: { label: 'Sarah — Warm, conversational American female', tone: 'Friendly modern dialogue voice.' },
    af_jessica: { label: 'Jessica — Bright, youthful American female', tone: 'Expressive young adult voice.' },
    af_river: { label: 'River — Smooth, calm American voice', tone: 'Relaxed, slightly androgynous modern delivery.' },
    am_adam: { label: 'Adam — Deep, grounded American male', tone: 'Rich, steady narrator voice great for fantasy, noir, and drama.' },
    am_michael: { label: 'Michael — Calm, steady American male', tone: 'Relaxed, conversational narrator tone.' },
    am_onyx: { label: 'Onyx — Rich, resonant bass male', tone: 'Low, dramatic voice suited for darker or epic stories.' },
    am_fenrir: { label: 'Fenrir — Energetic, bold American male', tone: 'Lively, intense voice for action or banter.' },
    am_puck: { label: 'Puck — Playful, light American male', tone: 'Quick, teasing, youthful cadence.' },
    am_eric: { label: 'Eric — Smooth, warm American male', tone: 'Easygoing modern dialogue voice.' },
    am_liam: { label: 'Liam — Clear, natural American male', tone: 'Grounded young adult male voice.' },
    bf_emma: { label: 'Emma — Crisp, storybook British female', tone: 'Classic British narration with clear articulation.' },
    bf_alice: { label: 'Alice — Refined, cool British female', tone: 'Composed British tone.' },
    bf_isabella: { label: 'Isabella — Warm, smooth British female', tone: 'Soft, expressive British dialogue voice.' },
    bf_lily: { label: 'Lily — Light, lively British female', tone: 'Bright British cadence.' },
    bm_george: { label: 'George — Classic, warm British male', tone: 'Fireside British storyteller tone.' },
    bm_daniel: { label: 'Daniel — Crisp, modern British male', tone: 'Clear contemporary British voice.' },
    bm_fable: { label: 'Fable — Theatrical British male', tone: 'Expressive storyteller voice.' },
    bm_lewis: { label: 'Lewis — Deep, grounded British male', tone: 'Measured, mature British cadence.' },
    alloy: { label: 'Alloy — Neutral, balanced narrator', tone: 'Even, versatile narrator voice.' },
    nova: { label: 'Nova — Warm, lively female', tone: 'Friendly, expressive female narrator.' },
    shimmer: { label: 'Shimmer — Soft, gentle female', tone: 'Light, calm narrator delivery.' },
    echo: { label: 'Echo — Smooth, calm male', tone: 'Measured, easygoing male narrator.' },
    fable: { label: 'Fable — Expressive British storyteller', tone: 'Theatrical British voice well suited for interactive fiction.' },
    onyx: { label: 'Onyx — Deep, authoritative male', tone: 'Low, cinematic male narrator.' },
});

export const KOKORO_PREFIX_DESC = Object.freeze({
    af: 'American female', am: 'American male', bf: 'British female', bm: 'British male',
    ef: 'Spanish female', em: 'Spanish male', ff: 'French female', hf: 'Hindi female',
    hm: 'Hindi male', if: 'Italian female', im: 'Italian male', jf: 'Japanese female',
    jm: 'Japanese male', pf: 'Portuguese female', pm: 'Portuguese male', zf: 'Mandarin female', zm: 'Mandarin male',
});

export function describeVoiceOption(id) {
    const clean = String(id || '').trim();
    if (!clean) return { label: 'Default voice', tone: '' };
    if (Object.hasOwn(VOICE_CATALOG, clean)) return VOICE_CATALOG[clean];
    const m = /^([a-z]{2})_([a-z0-9-]+)$/i.exec(clean);
    if (m) {
        const group = KOKORO_PREFIX_DESC[m[1].toLowerCase()];
        const name = m[2].charAt(0).toUpperCase() + m[2].slice(1);
        if (group) return { label: `${name} — ${group} (${clean})`, tone: `${group} voice.` };
    }
    if (clean.includes('+')) {
        return { label: `Blend: ${clean}`, tone: 'Custom blended server voice.' };
    }
    return { label: clean, tone: 'Custom server voice.' };
}
