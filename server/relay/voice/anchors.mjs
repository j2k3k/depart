/**
 * Layer 0: Unified manifest-verified WAV anchor store backing both
 * `<dataRoot>/voice-storybook` and `<dataRoot>/voice-accents`.
 *
 * Zero mutable module globals — each server instantiates its own `createAnchorRegistry`,
 * while stateless helpers accept an explicit `dir` (falling back to env/default paths).
 * Never create, update, or cache these assets during play.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { resolveUserPath } from '../../platform.mjs';
import { pickExisting } from '../../util.mjs';
import { MAX_UPLOAD_WAV_BYTES, normalizeAudioTo24kWav, validateWav } from './presets.mjs';
import {
    ACCENT_ANCHOR_BASES,
    ANCHOR_ID_RE,
    DEFAULT_AUDITION_TEXT,
    DEFAULT_REGIONAL_ANCHORS,
} from '../../../shared/lib/world-rules.js';

const DEFAULT_ACCENT_TEXT = 'I thought you might come back before dark. Listen carefully now, can you hear that sound by the door? There it is again.';

const HUMAN_ANCHOR_BLEND = 0.15;
const REGIONAL_ANCHOR_BLEND = 0.30;
const BROGUE_ANCHOR_BLEND = 0.42;

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const STANDARD_ANCHORS = new Set(DEFAULT_REGIONAL_ANCHORS);

export const storybookPerformance = Object.freeze({ temperature: 0.72, top_p: 0.96 });

/**
 * Resolves a voice data directory (`voice-storybook`, `voice-accents`, `voice-presets`)
 * honoring explicit override -> `process.env[envVar]` -> `DEPART_DATA_ROOT/<subDir>` -> `data.noindex/` -> `data/`.
 */
export function resolveVoiceDataDir(envVar, subDir, overrideDir = '') {
    const explicit = resolveUserPath(overrideDir, { baseDir: REPO_ROOT });
    if (explicit) return explicit;
    const fromEnv = envVar ? resolveUserPath(process.env[envVar], { baseDir: REPO_ROOT }) : '';
    if (fromEnv) return fromEnv;
    const envDataRoot = resolveUserPath(process.env.DEPART_DATA_ROOT, { baseDir: REPO_ROOT });
    return pickExisting([
        envDataRoot ? path.join(envDataRoot, subDir) : '',
        path.join(REPO_ROOT, 'data.noindex', subDir),
        path.join(REPO_ROOT, 'data', subDir),
    ]);
}

/**
 * Per-instance mtime-cached directory manifest loader (zero hidden module-level state).
 */
export function createMtimeDirCache({ resolveDir, fileName, parse, empty }) {
    let cachedDir = null;
    let cachedMtime = -1;
    let cachedValue = empty();

    return function load() {
        const dir = resolveDir();
        if (!dir) return empty();
        const target = path.join(dir, fileName);
        try {
            const st = fs.statSync(target);
            if (cachedDir === dir && cachedMtime === st.mtimeMs) return cachedValue;
            cachedValue = parse(dir, target);
            cachedDir = dir;
            cachedMtime = st.mtimeMs;
            return cachedValue;
        } catch {
            cachedDir = dir;
            cachedMtime = -1;
            cachedValue = empty();
            return cachedValue;
        }
    };
}

/**
 * Mtime-cached `manifest.json` + SHA-256 verified `.wav` loader bound to one directory.
 */
function createManifestWavStore(resolveDir) {
    const load = createMtimeDirCache({
        resolveDir,
        fileName: 'manifest.json',
        empty: () => new Map(),
        parse: (_dir, manifestPath) => {
            const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const map = new Map();
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                for (const [id, entry] of Object.entries(raw)) {
                    if (!ANCHOR_ID_RE.test(id)) continue;
                    const transcript = Array.isArray(entry) ? entry[0] : entry?.transcript;
                    const sha256 = Array.isArray(entry) ? entry[1] : entry?.sha256;
                    if (typeof transcript === 'string' && transcript && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)) {
                        map.set(id, [transcript, sha256]);
                    }
                }
            }
            return map;
        },
    });

    function readWav(id) {
        if (typeof id !== 'string' || !ANCHOR_ID_RE.test(id)) return null;
        const entry = load().get(id);
        if (!entry) return null;
        try {
            const audio = fs.readFileSync(path.join(resolveDir(), `${id}.wav`));
            if (createHash('sha256').update(audio).digest('hex') !== entry[1]) {
                audio.fill(0);
                return null;
            }
            try {
                return validateWav(audio, MAX_UPLOAD_WAV_BYTES);
            } catch {
                try {
                    return normalizeAudioTo24kWav(audio, { maxOutBytes: MAX_UPLOAD_WAV_BYTES });
                } finally {
                    audio.fill(0);
                }
            }
        } catch { /* Missing or altered anchor falls back safely to local voice design. */ }
        return null;
    }

    return { load, readWav };
}

function accentAnchorBlend(accent) {
    if (accent === 'southern English') return HUMAN_ANCHOR_BLEND;
    if (accent === 'Scottish' || accent === 'Irish') return BROGUE_ANCHOR_BLEND;
    return REGIONAL_ANCHOR_BLEND;
}

/** Per-server anchor registry bound cleanly to configured storybook and accent directories. */
export function createAnchorRegistry({ storybookDir = '', accentsDir = '' } = {}) {
    const storybook = createManifestWavStore(() => resolveVoiceDataDir('DEPART_STORYBOOK_DIR', 'voice-storybook', storybookDir));
    const accents = createManifestWavStore(() => resolveVoiceDataDir('DEPART_ACCENTS_DIR', 'voice-accents', accentsDir));

    const transcriptFor = id => storybook.load().get(id)?.[0] ?? DEFAULT_AUDITION_TEXT;
    const readStorybook = id => storybook.readWav(id);
    const listStorybookAnchors = () => [...storybook.load().keys()].filter(id => id !== 'narrator');

    const isAccentAnchor = id => typeof id === 'string' && (accents.load().has(id) || STANDARD_ANCHORS.has(id));
    const accentTranscript = id => accents.load().get(id)?.[0] ?? (STANDARD_ANCHORS.has(id) ? DEFAULT_ACCENT_TEXT : '');
    const listAccentAnchors = () => [...new Set([...accents.load().keys(), ...STANDARD_ANCHORS])];
    const readAccentAnchor = id => accents.readWav(id);

    function accentAnchorId(accent, register = 'androgynous', pitch = 'mid') {
        const base = ACCENT_ANCHOR_BASES[accent];
        if (!base) return null;
        const gender = register === 'masculine' ? 'm'
            : register === 'feminine' ? 'f'
                : (pitch === 'low' || pitch === 'very low') ? 'm' : 'f';
        const id = `${base}-${gender}`;
        return isAccentAnchor(id) ? id : null;
    }

    return {
        transcriptFor,
        readStorybook,
        listStorybookAnchors,
        isAccentAnchor,
        accentTranscript,
        listAccentAnchors,
        accentAnchorId,
        accentAnchorBlend,
        readAccentAnchor,
    };
}

export const defaultAnchors = createAnchorRegistry();

/** Stateless directory-scoped listings for World Rules UI dropdowns (zero global state). */
export function listStorybookAnchors(storybookDir = '') {
    return storybookDir ? createAnchorRegistry({ storybookDir }).listStorybookAnchors() : defaultAnchors.listStorybookAnchors();
}

export function listAccentAnchors(accentsDir = '') {
    return accentsDir ? createAnchorRegistry({ accentsDir }).listAccentAnchors() : defaultAnchors.listAccentAnchors();
}
