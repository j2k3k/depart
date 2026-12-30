/**
 * Single source of truth for SFW recommended local models and optional studios.
 *
 * Pure isomorphic ES module (zero Node or browser DOM globals) shared across:
 *   - CLI setup wizard & diagnostics (`server/cli/setup-wizard.mjs`, `server/cli/diagnostics.mjs`)
 *   - Server setup API (`server/setup-probe.mjs`)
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

export const LOCAL_LLM_PRESET_HINTS = Object.freeze({
    koboldcpp: Object.freeze({
        short: 'Best overall: automatic model switching & Try Guard.',
        detail: 'Recommended for Windows, macOS, and Linux: hot model switching and crash-proof Try Guard. Start KoboldCpp on port 5011, or put KoboldCpp and a .gguf model in your models folder.',
        cli: '',
    }),
    ollama: Object.freeze({
        short: 'Ollama local server (port 11434).',
        detail: 'Beta (OpenAI-compatible). Install Ollama, run a model (e.g. "ollama pull llama3.1:8b"), and keep Ollama running on port 11434.',
        cli: 'Install Ollama (https://ollama.com), run e.g. "ollama pull qwen3:8b", and keep Ollama running on port 11434.',
    }),
    lmstudio: Object.freeze({
        short: 'LM Studio local server (port 1234).',
        detail: 'Beta (OpenAI-compatible). Open LM Studio, load a model, and start the Local Server on port 1234.',
        cli: 'Open LM Studio, load a model, and start the Local Server on port 1234.',
    }),
    'llama-server': Object.freeze({
        short: 'llama.cpp server (port 8080).',
        detail: 'Beta (OpenAI-compatible). Start llama.cpp\'s llama-server locally on port 8080 (with --slots enabled for best performance).',
        cli: 'Start llama.cpp\'s llama-server locally on port 8080 (pass --slots for best performance).',
    }),
});

/** Formats a byte count into MB (1 decimal) or GB (2 decimals) for download progress readouts. */
export function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 MB';
    if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`;
    return `${(n / 1048576).toFixed(1)} MB`;
}

/** Formats host OS/arch, memory, and optional tier label into a concise hardware summary line. */
export function formatHardwareSummary(hw, {
    includeMemory = true,
    memoryFirst = false,
    memoryUnit = 'RAM',
    intelLabel = 'macOS (Intel)',
    fallbackPlatform = true,
    tierLabel = '',
} = {}) {
    if (!hw) return '';
    const os = hw.platform === 'darwin'
        ? (hw.arch === 'arm64' ? 'macOS \u00b7 Apple Silicon' : intelLabel)
        : (hw.platform === 'win32'
            ? 'Windows'
            : (hw.platform === 'linux' ? 'Linux' : (fallbackPlatform ? (hw.platform || '') : '')));
    const mem = includeMemory && hw.totalMemoryGB ? `${hw.totalMemoryGB} GB ${memoryUnit}` : '';
    const parts = memoryFirst ? [mem, os, tierLabel] : [os, mem, tierLabel];
    return parts.filter(Boolean).join(' \u00b7 ');
}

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

/**
 * Picks up to `limit` backend-compatible recommended story models for the given memory (or
 * an existing `recommendModelsForMemory()` result), falling back when no models fit memory.
 */
export function pickRecommendedStoryModels(memoryGB, limit = 3, opts = {}) {
    const isRec = Boolean(memoryGB && typeof memoryGB === 'object' && Array.isArray(memoryGB.models));
    const options = (limit && typeof limit === 'object') ? limit : (opts && typeof opts === 'object' ? opts : {});
    const rawLimit = (limit && typeof limit === 'object') ? (limit.limit ?? 3) : limit;
    const cap = Number.isFinite(Number(rawLimit)) && Number(rawLimit) >= 0 ? Math.floor(Number(rawLimit)) : 3;
    const rec = isRec ? memoryGB : recommendModelsForMemory(memoryGB, options);
    const compatible = (Array.isArray(rec?.models) ? rec.models : []).filter(m => m.supportsBackend !== false);
    const fitting = compatible.filter(m => m.fits);
    if (fitting.length) return fitting.slice(0, cap);
    const fallbackTail = Number(options.fallbackTail);
    if (Number.isFinite(fallbackTail) && fallbackTail > 0) {
        return compatible.slice(-Math.floor(fallbackTail)).slice(0, cap);
    }
    return (compatible.length ? compatible : (Array.isArray(rec?.models) ? rec.models : [])).slice(0, cap);
}
