/**
 * Cross-platform loopback HTTP image painter adapter (`sd-webui` & `openai-images`).
 * Strictly rejects any non-loopback endpoint; prompts are never logged.
 */
import { parseLoopbackUrl } from '../platform.mjs';
import { applyPromptRewrites, cleanPromptText } from '../../shared/lib/pictures.js';

export function sanitizeHttpPrompt(prompt, painterRules = null) {
    return cleanPromptText(applyPromptRewrites(prompt, painterRules), { stripRefs: true });
}

const MAX_HTTP_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_HTTP_IMAGE_B64_LEN = Math.ceil((MAX_HTTP_IMAGE_BYTES * 4) / 3) + 64;

export function detectImageExtension(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 4) return '';
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
        return 'png';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'jpg';
    }
    if (bytes.length >= 12
        && bytes.toString('ascii', 0, 4) === 'RIFF'
        && bytes.toString('ascii', 8, 12) === 'WEBP') {
        return 'webp';
    }
    return '';
}

function resolveBase(provider, endpoint) {
    return parseLoopbackUrl(endpoint, provider === 'openai-images' ? 8080 : 7860);
}

async function fetchModelList({ provider, endpoint, apiKey = '', fetchImpl = globalThis.fetch }) {
    const isOai = provider === 'openai-images';
    const base = resolveBase(provider, endpoint);
    if (!base) return { ok: false, base: '', status: 0, res: null, isOai };
    try {
        const res = await fetchImpl(`${base}${isOai ? '/v1/models' : '/sdapi/v1/sd-models'}`, {
            method: 'GET',
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
            signal: AbortSignal.timeout(2500),
            redirect: 'error',
        });
        return { ok: true, base, status: res.status, res, isOai };
    } catch {
        return { ok: false, base, status: 0, res: null, isOai };
    }
}

export async function listHttpImageModels({ provider, endpoint, apiKey = '', fetchImpl = globalThis.fetch }) {
    const fallback = { standard: [{ id: 'auto', name: 'Server default' }], nsfw: [] };
    const result = await fetchModelList({ provider, endpoint, apiKey, fetchImpl });
    if (!result.ok || !result.res?.ok) return fallback;
    try {
        const data = await result.res.json();
        const rawList = result.isOai
            ? (Array.isArray(data?.data) ? data.data.map(m => String(m?.id || '').trim()).filter(Boolean) : [])
            : (Array.isArray(data) ? data.map(m => String(m?.title || m?.model_name || m?.name || '').trim()).filter(Boolean) : []);
        const models = [...new Set(rawList)].map(id => ({ id, name: id }));
        return {
            standard: [{ id: 'auto', name: 'Server default' }, ...models],
            nsfw: models,
        };
    } catch {
        return fallback;
    }
}

export async function runHttpPaintItem({ provider, endpoint, apiKey = '', model = '', item, painterRules = null, signal, fetchImpl = globalThis.fetch }) {
    const isOai = provider === 'openai-images';
    const base = resolveBase(provider, endpoint);
    if (!base) throw new Error('Painter endpoint must be a local loopback URL (127.0.0.1).');
    const chosenModel = (item.image_model?.name && item.image_model.name !== 'auto') ? item.image_model.name : model;
    const cleanPrompt = sanitizeHttpPrompt(item.prompt, painterRules);
    const started = Date.now();
    const sdSteps = Number.isInteger(item.steps) && item.steps > 0 ? item.steps : 20;
    const body = isOai
        ? { ...(chosenModel ? { model: chosenModel } : {}), prompt: cleanPrompt, n: 1, size: `${item.width}x${item.height}`, response_format: 'b64_json' }
        : { prompt: cleanPrompt, width: item.width, height: item.height, steps: sdSteps, seed: Number.isInteger(item.seed) ? item.seed : -1, cfg_scale: 5.5, ...(chosenModel ? { override_settings: { sd_model_checkpoint: chosenModel } } : {}) };
    const res = await fetchImpl(`${base}${isOai ? '/v1/images/generations' : '/sdapi/v1/txt2img'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
    });
    if (!res.ok) throw new Error(`Local image server returned HTTP ${res.status}`);
    const data = await res.json();
    const rawB64 = isOai ? data?.data?.[0]?.b64_json : (Array.isArray(data?.images) ? data.images[0] : '');
    if (typeof rawB64 !== 'string' || !rawB64) throw new Error('Local image server returned no image data');
    const b64 = rawB64.includes(',') ? rawB64.split(',').pop() : rawB64;
    if (!b64 || b64.length > MAX_HTTP_IMAGE_B64_LEN) {
        throw new Error('Local image server returned an oversized image payload');
    }
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_HTTP_IMAGE_BYTES) {
        throw new Error('Local image server returned an oversized image payload');
    }
    const ext = detectImageExtension(bytes);
    if (!ext) {
        throw new Error('Local image server returned unsupported image data');
    }
    return {
        bytes,
        ext,
        seconds: Math.round((Date.now() - started) / 10) / 100,
        engine: chosenModel || (isOai ? 'OpenAI-Compatible Local Painter' : 'Local SDAPI'),
    };
}
