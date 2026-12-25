/**
 * Standalone local tokenizer service.
 * Uses bundled SentencePiece models (llama.model, gemma.model)
 * for zero-GPU-lock local prompt sizing, plus optional KoboldCpp /api/extra/tokencount.
 *
 * Privacy guarantee:
 *  - Saved story token counts are cached in RAM only, keyed by SHA-256 digest (never plaintext, never on disk).
 *  - Private Try requests (`privateTry: true`) never read or write the shared cache.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SentencePieceProcessor } from '@agnai/sentencepiece-js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MODEL_DIR = path.join(HERE, 'tokenizers');
const BYTES_PER_TOKEN = 3.35;
const MAX_CACHE_ENTRIES = 4096;

function guesstimateTokens(str) {
    if (!str) return 0;
    return Math.ceil(Buffer.byteLength(String(str), 'utf8') / BYTES_PER_TOKEN);
}

/**
 * Selects the best SentencePiece tokenizer family for local textgen models.
 * Note: "glistening-gem-31b" and "qwen3.6-27b" fall back to 'llama', matching live behavior.
 */
function selectTokenizerKind(modelName = '', capabilities = null) {
    const override = String(capabilities?.tokenizerKind || '').toLowerCase();
    if (override === 'gemma' || override === 'llama') return override;
    const name = String(modelName || '').toLowerCase();
    if (name.includes('gemma') || name.includes('gemini') || name.includes('learnlm')) return 'gemma';
    return 'llama';
}

class LazySentencePiece {
    #path;
    #instance = null;
    #loading = null;

    constructor(modelPath) {
        this.#path = modelPath;
    }

    async get() {
        if (this.#instance) return this.#instance;
        if (!this.#loading) {
            this.#loading = (async () => {
                const spp = new SentencePieceProcessor();
                await spp.load(this.#path);
                this.#instance = spp;
                return spp;
            })().catch(err => {
                this.#loading = null;
                throw err;
            });
        }
        return this.#loading;
    }
}

export function createTokenizer({ modelDir = DEFAULT_MODEL_DIR } = {}) {
    const models = {
        llama: new LazySentencePiece(path.join(modelDir, 'llama.model')),
        gemma: new LazySentencePiece(path.join(modelDir, 'gemma.model')),
    };
    const cache = new Map();

    function cacheKey(kind, text) {
        return `${kind}:${crypto.createHash('sha256').update(text).digest('base64url')}`;
    }

    function cacheSet(key, value) {
        if (cache.size >= MAX_CACHE_ENTRIES) {
            // Evict oldest 25% in insertion order.
            let drop = Math.floor(MAX_CACHE_ENTRIES / 4);
            for (const k of cache.keys()) {
                cache.delete(k);
                if (--drop <= 0) break;
            }
        }
        cache.set(key, value);
    }

    async function encodeRaw(text, kind = 'llama') {
        const str = String(text ?? '');
        if (!str.length) return { ids: [], count: 0, chunks: [] };
        const loader = models[kind] || models.llama;
        try {
            const spp = await loader.get();
            const ids = spp.encodeIds(str);
            return { ids, count: ids.length, spp };
        } catch {
            return { ids: [], count: guesstimateTokens(str), spp: null };
        }
    }

    async function count(text, { kind = 'llama', padding = 0, privateTry = false, localCache = null } = {}) {
        const str = String(text ?? '');
        if (!str.length) return 0;
        const k = kind === 'gemma' ? 'gemma' : 'llama';
        const key = cacheKey(k, str);
        if (localCache?.has(key)) return localCache.get(key) + padding;
        if (!privateTry && cache.has(key)) {
            const hit = cache.get(key);
            // Refresh LRU recency.
            cache.delete(key);
            cache.set(key, hit);
            return hit + padding;
        }
        const { count: n } = await encodeRaw(str, k);
        if (localCache) localCache.set(key, n);
        else if (!privateTry) cacheSet(key, n);
        return n + padding;
    }

    async function countBatch(texts, opts = {}) {
        const out = [];
        for (const text of texts) {
            out.push(await count(text, opts));
        }
        return out;
    }

    async function encode(text, { kind = 'llama' } = {}) {
        const str = String(text ?? '');
        if (!str.length) return { ids: [], count: 0, chunks: [] };
        const { ids, count: n, spp } = await encodeRaw(str, kind);
        const chunks = spp ? spp.encodePieces(str) : [];
        return { ids, count: n, chunks };
    }

    function clearCache() {
        cache.clear();
    }

    return { count, countBatch, encode, selectTokenizerKind, clearCache, cacheSize: () => cache.size };
}
