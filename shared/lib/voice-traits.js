/**
 * Shared vocal-trait catalog for VoiceDesign (used by both server voice-design.mjs and web world-rules-ui.js).
 */
export const VOICE_TRAITS = Object.freeze({
    accent: ['neutral', 'southern English', 'northern English', 'London', 'Scottish', 'Welsh', 'Irish', 'American', 'Australian', 'Canadian', 'Indian', 'New Zealand'],
    age: ['young adult', 'very young child', 'child', 'teenager', 'adult', 'middle-aged', 'elderly'],
    register: ['androgynous', 'masculine', 'feminine'],
    pitch: ['mid', 'very low', 'low', 'high', 'very high'],
    texture: ['clear', 'airy', 'breathy', 'raspy', 'gravelly', 'silky', 'nasal', 'reedy', 'husky', 'cracked'],
    pace: ['conversational', 'measured', 'quick', 'slow', 'hesitant'],
    tone: ['natural', 'gentle', 'warm', 'lively', 'stern', 'shy', 'playful', 'earnest', 'reserved', 'wry', 'solemn'],
});
