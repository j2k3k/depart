/**
 * Image model discovery for <modelsDir>/image_models/{standard,nsfw}.
 *
 * Each subfolder under `standard/` or `nsfw/` (including symlinks to local or Hugging Face cache
 * model folders) is discovered automatically. No restart or preload is needed — the selected
 * model path and inferred mflux architecture are simply passed to painter.py when a batch runs.
 *
 * An optional `model.json` inside any model folder can override metadata:
 *   { "name": "My Model", "kind": "z-image-turbo"|"z-image"|"qwen-image-2.1-turbo"|"qwen-image-2.1"|"flux2-klein-4b"|"flux2-klein-9b"|"flux-schnell"|"flux-dev"|"anima-turbo"|"anima-base"|"anima-aesthetic", "quantize": 4|8|null, "steps": 9, "blurb": "..." }
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUserPath } from '../platform.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

function defaultImageModelsDir() {
    const explicit = resolveUserPath(process.env.DEPART_IMAGE_MODELS_DIR, { baseDir: REPO_ROOT });
    if (explicit) return explicit;
    const modelsDir = resolveUserPath(process.env.DEPART_MODELS_DIR, { baseDir: REPO_ROOT });
    if (modelsDir) return path.join(modelsDir, 'image_models');
    return path.join(REPO_ROOT, 'models', 'image_models');
}

const SAFE_KIND_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const KIND_DEFAULTS = JSON.parse(fs.readFileSync(new URL('./image-model-specs.json', import.meta.url), 'utf8'));

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** True if `dir` looks like a real mflux/diffusers model directory (has transformer/ or model_index.json). */
function looksLikeImageModel(dir) {
    try {
        const real = fs.realpathSync(dir);
        if (!fs.statSync(real).isDirectory()) return false;
        return fs.existsSync(path.join(real, 'transformer'))
            || fs.existsSync(path.join(real, 'turbo.safetensors'))
            || fs.existsSync(path.join(real, 'raw.safetensors'))
            || fs.existsSync(path.join(real, 'model_index.json'))
            || fs.existsSync(path.join(real, 'model.json'));
    } catch {
        return false;
    }
}

/** Infers the mflux model kind from model.json, model_index.json, or the folder name. */
function detectImageKind(folderName, realDir, meta = null) {
    if (typeof meta?.kind === 'string' && SAFE_KIND_RE.test(meta.kind.trim())) return meta.kind.trim().toLowerCase();
    const idx = readJson(path.join(realDir, 'model_index.json'));
    const cls = String(idx?._class_name || '');
    const lower = `${folderName} ${path.basename(realDir)}`.toLowerCase();

    if (/qwenimage21/i.test(cls) || /qwen.*image.*2\.?1/i.test(lower)) {
        return /turbo/i.test(lower) || idx?.sample_sigmas?.length <= 10 ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1';
    }
    if (/flux2klein/i.test(cls) || /flux\.?2.*klein/i.test(lower)) {
        return /9b/i.test(lower) ? 'flux2-klein-9b' : 'flux2-klein-4b';
    }
    if (/anima/i.test(cls) || /\banima\b/i.test(lower)) {
        if (/turbo/i.test(lower)) return 'anima-turbo';
        if (/aesthetic/i.test(lower)) return 'anima-aesthetic';
        return 'anima-base';
    }
    if (/fluxpipeline/i.test(cls) || /flux\.?1/i.test(lower)) {
        return /schnell/i.test(lower) ? 'flux-schnell' : 'flux-dev';
    }
    if (/krea[-_ ]?2/i.test(lower) || fs.existsSync(path.join(realDir, 'turbo.safetensors')) || fs.existsSync(path.join(realDir, 'raw.safetensors'))) {
        return /raw/i.test(lower) ? 'krea-2-raw' : 'krea-2';
    }
    if (/z[-_]?image/i.test(lower) || /zimage/i.test(lower)) {
        return /turbo|mflux-4bit/i.test(lower) ? 'z-image-turbo' : 'z-image';
    }
    // Pre-quantized mflux folder with transformer/*.safetensors and no model_index.json defaults to Z-Image Turbo.
    return 'z-image-turbo';
}

/** True when the folder already holds pre-quantized mflux weights (so mflux shouldn't re-quantize on load). */
function isPrequantized(folderName, realDir) {
    if (/[_-](4|8)bit\b/i.test(folderName) || /[_-](4|8)bit\b/i.test(path.basename(realDir))) return true;
    for (const rel of [path.join('transformer', 'model.safetensors.index.json'), 'model.safetensors.index.json']) {
        const idx = readJson(path.join(realDir, rel));
        if (idx && typeof idx.weight_map === 'object') {
            const keys = Object.keys(idx.weight_map);
            if (keys.some(k => k.endsWith('.scales') || k.endsWith('.biases'))) return true;
        }
    }
    return false;
}

function slug(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
}

function prettyName(folderName) {
    return String(folderName || '').replace(/[-_]+/g, ' ').trim();
}

/** Scans one category folder (`standard` or `nsfw`) and returns its model descriptors. */
export function scanImageCategory(rootDir, category) {
    const dir = path.join(rootDir, category);
    if (!fs.existsSync(dir)) return [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const out = [];
    for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (!looksLikeImageModel(full)) continue;
        let real;
        try { real = fs.realpathSync(full); } catch { continue; }
        const meta = readJson(path.join(real, 'model.json'));
        const kind = detectImageKind(ent.name, real, meta);
        const defs = KIND_DEFAULTS[kind] || {
            label: String(meta?.name || prettyName(kind)),
            steps: 8,
            quantize: 4,
            quantLabel: '4-bit',
            supportsRefs: false,
            maxRefs: 0,
        };
        const preq = isPrequantized(ent.name, real);
        const quantize = meta && 'quantize' in meta ? meta.quantize : (preq ? null : defs.quantize);
        const steps = Number.isInteger(meta?.steps) ? meta.steps : defs.steps;
        const quantTag = preq
            ? ((`${ent.name} ${path.basename(real)}`.match(/(?:^|[^a-z0-9])([48])[-_]?bit(?=$|[^a-z0-9])/i)?.[1] || '4') + '-bit')
            : (quantize ? `${quantize}-bit` : defs.quantLabel);

        out.push({
            id: slug(ent.name),
            name: String(meta?.name || prettyName(ent.name)),
            kind,
            path: real,
            quantize,
            quant: quantTag,
            steps,
            blurb: String(meta?.blurb || defs.label),
            supportsRefs: Boolean(defs.supportsRefs),
            maxRefs: Number(defs.maxRefs) || 0,
        });
    }
    return out;
}

export function hasAnyImageModel(rootDir = defaultImageModelsDir()) {
    return scanImageCategory(rootDir, 'standard').length > 0 || scanImageCategory(rootDir, 'nsfw').length > 0;
}

/**
 * Lists both `standard` and `nsfw` image models from `rootDir`.
 * Always includes an `auto` option at the top of `standard` (keeps the smart Qwen-Image / FLUX.2 klein / Z-Image routing).
 */
export function listImageModels(rootDir = defaultImageModelsDir()) {
    const standard = [
        {
            id: 'auto',
            name: 'Auto',
            kind: 'auto',
            path: '',
            quantize: null,
            quant: 'Smart',
            steps: null,
            blurb: 'Automatically picks the best available local model for portraits, scenes, and LoRAs.',
        },
        ...scanImageCategory(rootDir, 'standard'),
    ];
    const nsfw = scanImageCategory(rootDir, 'nsfw');
    return { standard, nsfw, dir: rootDir };
}

/** Resolves a client-selected id for a category into a safe descriptor (never accepts arbitrary paths). */
export function resolveImageModel(category, id, rootDir = defaultImageModelsDir()) {
    const cleanId = String(id || '').trim();
    if (!cleanId || (category === 'standard' && cleanId === 'auto')) return null;
    const list = scanImageCategory(rootDir, category === 'nsfw' ? 'nsfw' : 'standard');
    return list.find(m => m.id === cleanId) || null;
}
