/**
 * Loader for externalized per-model capability & launcher overrides.
 * Defaults to server/relay/model-profiles.json; override path via DEPART_MODEL_PROFILES.
 *
 * Example model-profiles.json entry:
 *   {
 *     "defaultModel": "My-Preferred-Model.gguf",
 *     "defaults": { "kvBorrow": true },
 *     "models": [
 *       {
 *         "name": "Custom Fine-tune",
 *         "match": "^my-custom-32b",
 *         "kvBorrow": true,
 *         "inlineLore": true,
 *         "storyBuffer": true,
 *         "launch": { "contextsize": 32768, "batchsize": 512 }
 *       }
 *     ]
 *   }
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectModelCapabilities } from '../../shared/lib/model-capabilities.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PATH = path.join(HERE, 'model-profiles.json');

function readProfilesFrom(target, cache = null) {
    try {
        if (cache) {
            const st = fs.statSync(target);
            const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
            const hit = cache.get(target);
            if (hit && hit.stamp === stamp) return hit.profiles;
            const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
            const profiles = parsed && typeof parsed === 'object' ? parsed : {};
            cache.set(target, { stamp, profiles });
            return profiles;
        }
        const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

/** Per-server model-profile store with isolated stat caching (zero global mutable state). */
export function createModelProfileStore(customPath = '') {
    const boundPath = String(customPath || '').trim();
    const cache = new Map();
    const targetFor = (override = '') => override || boundPath || process.env.DEPART_MODEL_PROFILES || DEFAULT_PATH;
    return {
        profilePath: boundPath,
        load(override = '') {
            return readProfilesFrom(targetFor(override), cache);
        },
        resolveCapabilities({ modelName = '', chatTemplate = '', nCtx = 0, profilePath = '' } = {}) {
            return detectModelCapabilities({
                modelName,
                chatTemplate,
                nCtx,
                profiles: readProfilesFrom(targetFor(profilePath), cache),
            });
        },
    };
}

export function loadModelProfiles(customPath = '', store = null) {
    if (store?.load) return store.load(customPath);
    const target = customPath || process.env.DEPART_MODEL_PROFILES || DEFAULT_PATH;
    return readProfilesFrom(target, null);
}

export function resolveServerModelCapabilities({ modelName = '', chatTemplate = '', nCtx = 0, profilePath = '', store = null } = {}) {
    if (store?.resolveCapabilities) {
        return store.resolveCapabilities({ modelName, chatTemplate, nCtx, profilePath });
    }
    return detectModelCapabilities({
        modelName,
        chatTemplate,
        nCtx,
        profiles: loadModelProfiles(profilePath),
    });
}
