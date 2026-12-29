/**
 * Single source of truth for SFW recommended local models and optional studios.
 *
 * Pure isomorphic ES module (zero Node or browser DOM globals) shared across:
 *   - CLI setup wizard & diagnostics (`server/cli/setup-wizard.mjs`, `server/cli/diagnostics.mjs`)
 *   - Server setup API (`server/setup.mjs`)
 *   - In-browser Local AI Setup Wizard (`web/js/setup-ui.js`)
 *
 * Strictly SFW tested models only.
 */

export const LOCAL_LLM_PRESETS = Object.freeze([
    Object.freeze({ id: 'koboldcpp', label: 'KoboldCpp', backend: 'koboldcpp', host: '127.0.0.1', port: 5011, recommended: true }),
    Object.freeze({ id: 'ollama', label: 'Ollama', backend: 'openai-compat', host: '127.0.0.1', port: 11434 }),
    Object.freeze({ id: 'lmstudio', label: 'LM Studio', backend: 'openai-compat', host: '127.0.0.1', port: 1234 }),
    Object.freeze({ id: 'llama-server', label: 'llama-server', backend: 'openai-compat', host: '127.0.0.1', port: 8080 }),
]);

export function resolveLlmPreset(presets, backend, port, currentPreset = '') {
    const list = Array.isArray(presets) && presets.length ? presets : LOCAL_LLM_PRESETS;
    const exact = list.find(p => p.backend === backend && Number(p.port) === Number(port));
    if (exact) return exact.id;
    if (currentPreset && list.some(p => p.id === currentPreset && p.backend === backend)) return currentPreset;
    return backend === 'koboldcpp' ? 'koboldcpp' : 'ollama';
}

const STORY_MODELS = Object.freeze([
    Object.freeze({
        id: 'glistening-gem-31b',
        label: 'Glistening-Gem-31B-v2.2',
        family: 'Gemma 4 31B',
        quant: 'Q4_K_M',
        sizeGB: 18,
        minMemoryGB: 32,
        tier: 'verified',
        badge: 'Primary Pick',
        backends: Object.freeze(['koboldcpp', 'llama-server', 'lmstudio']),
        ollamaTag: '',
        hfRepo: 'mradermacher/Glistening-Gem-31B-v2.2-GGUF',
        hfFile: 'Glistening-Gem-31B-v2.2.Q4_K_M.gguf',
        summary: 'Live-verified primary story model with strong narrative voice and native Gemma 4 support.',
    }),
    Object.freeze({
        id: 'qwen3.6-27b',
        label: 'Qwen3.6-27B',
        family: 'Qwen 3.6 27B',
        quant: 'Q4_K_M / Q6_K_XL',
        sizeGB: 16,
        minMemoryGB: 32,
        tier: 'verified',
        badge: 'Live-Verified',
        backends: Object.freeze(['koboldcpp', 'llama-server', 'lmstudio']),
        ollamaTag: '',
        hfRepo: 'unsloth/Qwen3.6-27B-GGUF',
        hfFile: 'Qwen3.6-27B-Q4_K_M.gguf',
        summary: 'Live-verified story model with balanced prose, sharp dialogue, and reliable pacing.',
    }),
    Object.freeze({
        id: 'qwen4-35b-a3b',
        label: 'Qwen4-35B-A3B',
        family: 'Qwen 4 MoE',
        quant: 'UD-Q4_K_M',
        sizeGB: 35,
        minMemoryGB: 48,
        tier: 'verified',
        badge: 'Fast MoE',
        backends: Object.freeze(['koboldcpp', 'llama-server', 'lmstudio']),
        ollamaTag: '',
        hfRepo: 'unsloth/Qwen4-35B-A3B-GGUF',
        hfFile: '',
        summary: 'Live-verified Mixture-of-Experts model for fast generation with native Depart support.',
    }),
    Object.freeze({
        id: 'qwen3-14b',
        label: 'Qwen3-14B',
        family: 'Qwen 3 14B',
        quant: 'Q4_K_M',
        sizeGB: 9,
        minMemoryGB: 16,
        tier: 'lighter',
        badge: '16-31 GB Friendly',
        backends: Object.freeze(['koboldcpp', 'llama-server', 'lmstudio', 'ollama']),
        ollamaTag: 'qwen3:14b',
        hfRepo: 'unsloth/Qwen3-14B-GGUF',
        hfFile: 'Qwen3-14B-Q4_K_M.gguf',
        summary: 'Lighter fallback option for 16-31 GB RAM/VRAM systems.',
    }),
    Object.freeze({
        id: 'qwen3-8b',
        label: 'Qwen3-8B',
        family: 'Qwen 3 8B',
        quant: 'Q4_K_M',
        sizeGB: 5,
        minMemoryGB: 8,
        tier: 'lighter',
        badge: '8–16 GB Friendly',
        backends: Object.freeze(['koboldcpp', 'llama-server', 'lmstudio', 'ollama']),
        ollamaTag: 'qwen3:8b',
        hfRepo: 'unsloth/Qwen3-8B-GGUF',
        hfFile: 'Qwen3-8B-Q4_K_M.gguf',
        summary: 'Lighter compact option for 8–16 GB laptops and desktops.',
    }),
    Object.freeze({
        id: 'llama-3.1-8b',
        label: 'Llama-3.1-8B',
        family: 'Llama 3.1 8B',
        quant: 'Q4_K_M',
        sizeGB: 5,
        minMemoryGB: 8,
        tier: 'lighter',
        badge: 'Ollama Quickstart',
        backends: Object.freeze(['ollama', 'koboldcpp', 'llama-server', 'lmstudio']),
        ollamaTag: 'llama3.1:8b',
        hfRepo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF',
        hfFile: 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf',
        summary: 'Fast, widely available 8B starter model for Ollama or GGUF runners.',
    }),
]);

const PAINTING_ADDONS = Object.freeze([
    Object.freeze({
        id: 'z-image-turbo',
        label: 'Z-Image-Turbo',
        provider: 'mflux',
        steps: 9,
        supportsRefs: false,
        appleSiliconOnly: true,
        summary: 'Fast 9-step default scene painter via mflux on Apple Silicon.',
    }),
    Object.freeze({
        id: 'flux2-klein-4b',
        label: 'FLUX.2-klein-4B',
        provider: 'mflux',
        steps: 4,
        supportsRefs: true,
        appleSiliconOnly: true,
        summary: 'Fast 4-step portrait and reference-consistent image model via mflux.',
    }),
    Object.freeze({
        id: 'qwen-image-2.1-turbo',
        label: 'Qwen-Image-2.1-Turbo',
        provider: 'mflux',
        steps: 8,
        supportsRefs: false,
        appleSiliconOnly: true,
        summary: '8-step general scene image model via mflux on Apple Silicon.',
    }),
    Object.freeze({
        id: 'sd-webui-local',
        label: 'KoboldCpp Built-In SD / sd-webui / openai-images',
        provider: 'sd-webui',
        steps: 0,
        supportsRefs: false,
        appleSiliconOnly: false,
        summary: 'Cross-platform local image server on Windows, Linux, or Intel macOS (e.g. KoboldCpp --sdmodel, Forge, A1111, or local OpenAI Images).',
    }),
]);

const TTS_ADDONS = Object.freeze([
    Object.freeze({
        id: 'qwen3-tts-mlx',
        label: 'Qwen3-TTS (mlx-audio)',
        backend: 'mlx',
        appleSiliconOnly: true,
        summary: 'Local Apple Silicon Read Aloud with in-app Voice Studio and custom cloned WAV presets.',
    }),
    Object.freeze({
        id: 'openai-tts-local',
        label: 'Kokoro-FastAPI / Local OpenAI TTS',
        backend: 'openai-tts',
        endpoint: 'http://127.0.0.1:8880',
        appleSiliconOnly: false,
        summary: 'Cross-platform local OpenAI-compatible Read Aloud server (Windows, Linux, macOS) on 127.0.0.1:8880.',
    }),
]);

function normalizeBackend(raw) {
    const clean = String(raw || 'koboldcpp').trim().toLowerCase();
    if (clean === 'ollama' || clean === 'lmstudio' || clean === 'llama-server' || clean === 'openai-compat') {
        return clean;
    }
    return 'koboldcpp';
}

function classifyMemory(mem) {
    if (mem === null) {
        return {
            tier: 'unknown',
            tierLabel: 'Hardware Memory Unknown',
            summary: 'Showing live-verified 32 GB+ story picks first alongside lighter 8-31 GB options.',
        };
    }
    if (mem >= 32) {
        return {
            tier: 'high',
            tierLabel: '32 GB+ (Full Story Tier)',
            summary: 'Your system can comfortably run Depart\'s primary live-verified 27B–31B story models.',
        };
    }
    if (mem >= 24) {
        return {
            tier: 'mid',
            tierLabel: '24–31 GB (Lighter Tier)',
            summary: 'Best fit is Qwen3-14B, with room to spare for a longer story window.',
        };
    }
    return {
        tier: 'compact',
        tierLabel: '8–16 GB (Lighter Tier)',
        summary: 'Start with a lighter 8B–14B story model for smooth local performance.',
    };
}

/**
 * Recommends strictly SFW local story models and optional studio add-ons
 * tailored to system memory, selected backend preset, and OS/architecture.
 */
export function recommendModelsForMemory(totalMemoryGB, { backend = 'koboldcpp', platform = '', arch = '' } = {}) {
    const parsedMem = Number(totalMemoryGB);
    const mem = Number.isFinite(parsedMem) && parsedMem > 0 ? Math.round(parsedMem) : null;
    const cleanBackend = normalizeBackend(backend);
    const cleanPlatform = String(platform || '').trim().toLowerCase();
    const cleanArch = String(arch || '').trim().toLowerCase();
    const isAppleSilicon = cleanPlatform === 'darwin' && cleanArch !== 'x64';
    const { tier, tierLabel, summary } = classifyMemory(mem);

    const enriched = STORY_MODELS.map((m, idx) => {
        const supportsBackend = cleanBackend === 'openai-compat'
            ? true
            : m.backends.includes(cleanBackend);
        const fits = mem === null ? m.tier === 'verified' : mem >= m.minMemoryGB;
        return {
            ...m,
            fits,
            supportsBackend,
            _idx: idx,
        };
    });

    enriched.sort((a, b) => {
        if (a.supportsBackend !== b.supportsBackend) return a.supportsBackend ? -1 : 1;
        if (a.fits !== b.fits) return a.fits ? -1 : 1;
        if (a.fits && b.fits && a.tier !== b.tier) return a.tier === 'verified' ? -1 : 1;
        // STORY_MODELS is listed in order of preference, so needing more memory never outranks the primary pick.
        return a._idx - b._idx;
    });

    const models = enriched.map(({ _idx, ...item }) => item);
    const primary = models[0] || null;

    const painting = PAINTING_ADDONS
        .map(item => ({
            ...item,
            recommended: isAppleSilicon ? item.appleSiliconOnly : !item.appleSiliconOnly,
        }))
        .sort((a, b) => (a.recommended === b.recommended ? 0 : (a.recommended ? -1 : 1)));

    const tts = TTS_ADDONS
        .map(item => ({
            ...item,
            recommended: isAppleSilicon ? item.appleSiliconOnly : !item.appleSiliconOnly,
        }))
        .sort((a, b) => (a.recommended === b.recommended ? 0 : (a.recommended ? -1 : 1)));

    return {
        totalMemoryGB: mem,
        tier,
        tierLabel,
        summary,
        primary,
        models,
        addons: {
            painting,
            tts,
        },
    };
}
