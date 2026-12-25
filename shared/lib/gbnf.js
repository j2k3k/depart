/**
 * Zero-dependency GBNF grammar builders for llama.cpp / KoboldCpp `/v1/completions`
 * constrained decoding, plus per-engine HTTP 400/422 automatic fallback caching.
 *
 * Pure isomorphic ES module — zero Node or browser globals.
 */

import { slugifyId } from './text.js';
import { VOICE_TRAITS } from './voice-traits.js';

const JSON_STR_RULE = 'json-str ::= "\\"" ([^"\\\\\\x00-\\x1f] | "\\\\" (["\\\\/bfnrt] | "u" [0-9a-fA-F] [0-9a-fA-F] [0-9a-fA-F] [0-9a-fA-F]))* "\\""';
const WS_RULE = 'ws ::= [ \\t\\n]*';

/** Escapes a JS string for embedding inside a double-quoted GBNF literal. */
export function gbnfEscape(text) {
    return String(text ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
}

/** Formats a JS string as a GBNF literal matching the exact JSON-encoded string token. */
export function gbnfJsonString(value) {
    return `"${gbnfEscape(JSON.stringify(String(value ?? '')))}"`;
}

function safeRuleId(key, index) {
    return `v-${slugifyId(key, { fallback: String(index) })}`;
}

/**
 * Builds a closed-enum JSON object GBNF grammar (e.g. for `VOICE_TRAITS`).
 * Every key is emitted in canonical order and constrained strictly to its listed values.
 */
export function buildEnumObjectGrammar(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
    const props = [];
    const rules = [];
    let idx = 0;
    for (const [key, values] of Object.entries(schema)) {
        if (!key || !Array.isArray(values)) continue;
        const clean = [...new Set(values.map(v => String(v ?? '')).filter(Boolean))];
        if (!clean.length) continue;
        const ruleName = safeRuleId(key, idx++);
        props.push(`${gbnfJsonString(key)} ":" ws ${ruleName}`);
        rules.push(`${ruleName} ::= ${clean.map(gbnfJsonString).join(' | ')}`);
    }
    if (!props.length) return null;
    return [`root ::= "{" ws ${props.join(' "," ws ')} ws "}" ws`, ...rules, WS_RULE].join('\n');
}

export const VOICE_TRAITS_GRAMMAR = buildEnumObjectGrammar(VOICE_TRAITS);

/**
 * Builds a dynamic GBNF grammar for cross-platform LLM voice speaker casting.
 * Maps string keys `"1"`..`"N"` strictly to exact candidate names or JSON `null`.
 */
export function buildCastGrammar(candidates, questionCount) {
    const count = Number(questionCount);
    if (!Array.isArray(candidates) || !Number.isInteger(count) || count < 1 || count > 20) return null;
    const clean = [...new Set(candidates.map(c => String(c ?? '').trim()).filter(Boolean))].slice(0, 32);
    if (!clean.length) return null;
    const props = Array.from({ length: count }, (_, i) => `${gbnfJsonString(String(i + 1))} ":" ws candidate`);
    return [
        `root ::= "{" ws ${props.join(' "," ws ')} ws "}" ws`,
        `candidate ::= ${[...clean.map(gbnfJsonString), '"null"'].join(' | ')}`,
        WS_RULE,
    ].join('\n');
}

/**
 * Builds a compact JSON GBNF grammar for structured continuity extraction.
 * Constrains `changes[].field` strictly to `factFields`, requiring `topic` for
 * private-view fields (`knowledge`, `belief`, `unaware`) and omitting it for public fields.
 */
export function buildContinuityGrammar(factFields, privateFields = ['knowledge', 'belief', 'unaware']) {
    if (!Array.isArray(factFields) || !factFields.length) return null;
    const cleanAll = [...new Set(factFields.map(f => String(f ?? '').trim()).filter(Boolean))];
    if (!cleanAll.length) return null;
    const privateSet = new Set(Array.isArray(privateFields) ? privateFields : []);
    const pub = cleanAll.filter(f => !privateSet.has(f));
    const priv = cleanAll.filter(f => privateSet.has(f));
    const variants = [];
    const extra = [];
    if (pub.length) {
        variants.push('public-change');
        extra.push(
            'public-change ::= "{" ws "\\"subject\\":" ws json-str "," ws "\\"field\\":" ws public-field "," ws "\\"value\\":" ws json-str ws "}"',
            `public-field ::= ${pub.map(gbnfJsonString).join(' | ')}`,
        );
    }
    if (priv.length) {
        variants.push('private-change');
        extra.push(
            'private-change ::= "{" ws "\\"subject\\":" ws json-str "," ws "\\"field\\":" ws private-field "," ws "\\"topic\\":" ws json-str "," ws "\\"value\\":" ws json-str ws "}"',
            `private-field ::= ${priv.map(gbnfJsonString).join(' | ')}`,
        );
    }
    if (!variants.length) return null;
    return [
        'root ::= "{" ws "\\"title\\":" ws json-str "," ws "\\"memory\\":" ws json-str "," ws "\\"keys\\":" ws str-arr "," ws "\\"arc\\":" ws json-str "," ws "\\"changes\\":" ws changes-arr ws "}" ws',
        'changes-arr ::= "[" ws (change ("," ws change)*)? ws "]"',
        `change ::= ${variants.join(' | ')}`,
        ...extra,
        'str-arr ::= "[" ws (json-str ("," ws json-str)*)? ws "]"',
        JSON_STR_RULE,
        WS_RULE,
    ].join('\n');
}

/* ------------------------------------------------------------------ */
/* Per-Engine Grammar Capability Probe & Automatic HTTP 400/422 Cache */
/* ------------------------------------------------------------------ */

const NON_GRAMMAR_4XX_RE = /\b(?:context(?:[\s_-]+(?:length|size|window))?|n_ctx|prompt[\s_-]+(?:is[\s_-]+)?too[\s_-]+long|too[\s_-]+many[\s_-]+tokens|token[\s_-]+limit|max(?:imum)?[\s_-]+(?:context|tokens|length)|exceed(?:s|ed)?[\s_-]+(?:the[\s_-]+)?(?:available[\s_-]+)?context|input[\s_-]+(?:is[\s_-]+)?too[\s_-]+long|model[\s_-]+not[\s_-]+found)\b/i;

const engineGrammarCache = new WeakMap();

function cacheEntryFor(engine) {
    if (!engine || typeof engine !== 'object') return null;
    let entry = engineGrammarCache.get(engine);
    if (!entry) {
        entry = { byModel: new Map(), lastFlag: undefined };
        engineGrammarCache.set(engine, entry);
    }
    return entry;
}

function isUnrelatedClientError(errText) {
    const text = String(errText || '');
    if (!text || /\bgrammar\b/i.test(text)) return false;
    return NON_GRAMMAR_4XX_RE.test(text);
}

function replayBodyText(res, text) {
    if (!res || typeof res !== 'object') return res;
    try {
        Object.defineProperty(res, 'text', { value: async () => text, configurable: true, writable: true });
        if ('json' in res) {
            Object.defineProperty(res, 'json', { value: async () => JSON.parse(text), configurable: true, writable: true });
        }
    } catch { /* frozen response object */ }
    return res;
}

/** Returns cached grammar support (`true` | `false` | `null` if unknown) for `(engine, modelKey)`. */
export function getGrammarSupport(engine, modelKey = '') {
    if (!engine || typeof engine !== 'object') return null;
    const entry = engineGrammarCache.get(engine);
    if (entry && entry.lastFlag === false && engine.supportsGrammar === true) {
        // External reset (e.g. model swap clearAfterSwap() or explicit engine.setSupportsGrammar(true)).
        entry.byModel.clear();
        entry.lastFlag = true;
        return null;
    }
    if (engine.supportsGrammar === false && entry?.lastFlag !== false) {
        // External explicit disable on the engine itself.
        return false;
    }
    const key = String(modelKey || '');
    return entry?.byModel.has(key) ? entry.byModel.get(key) : null;
}

function setCachedGrammarSupport(engine, modelKey, supported) {
    const key = String(modelKey || '');
    const val = !!supported;
    const entry = cacheEntryFor(engine);
    if (entry) {
        if (entry.byModel.size >= 16 && !entry.byModel.has(key)) entry.byModel.clear();
        entry.byModel.set(key, val);
    }
    if (typeof engine?.setSupportsGrammar === 'function') {
        engine.setSupportsGrammar(val);
        if (entry) entry.lastFlag = val;
    }
}

/**
 * Executes `engine.complete(reqOpts)` with optional GBNF `grammar`.
 * On HTTP 400 or 422 (backends such as Ollama/LM Studio that reject `grammar`), caches
 * `false` strictly for `(engine, modelKey)` and immediately retries once without `grammar`.
 * Ignores unrelated context-length/prompt-too-long 400/422 errors, and never trips the
 * fallback cache on 409/499/502/503, aborts, or timeouts.
 */
export async function completeWithGrammar(engine, reqOpts, grammar, { modelKey = '' } = {}) {
    const hasGrammar = typeof grammar === 'string' && grammar.trim().length > 0;
    const supported = hasGrammar ? getGrammarSupport(engine, modelKey) : false;
    const withTel = (tag) => (reqOpts.telemetry ? { telemetry: { ...reqOpts.telemetry, grammar: tag } } : {});

    if (!hasGrammar || supported === false) {
        const response = await engine.complete({ ...reqOpts, ...withTel(hasGrammar ? 'fallback' : 'none') });
        return { response, usedGrammar: false, fellBack: hasGrammar && supported === false };
    }

    const first = await engine.complete({
        ...reqOpts,
        body: { ...reqOpts.body, grammar },
        ...withTel('ok'),
    });

    if (first && (first.status === 400 || first.status === 422)) {
        const errText = await first.text?.().catch(() => '') || '';
        if (isUnrelatedClientError(errText)) {
            return { response: replayBodyText(first, errText), usedGrammar: true, fellBack: false };
        }
        setCachedGrammarSupport(engine, modelKey, false);
        if (reqOpts.signal?.aborted) {
            return { response: replayBodyText(first, errText), usedGrammar: false, fellBack: true };
        }
        const retry = await engine.complete({ ...reqOpts, ...withTel('fallback') });
        return { response: retry, usedGrammar: false, fellBack: true };
    }

    if (first?.ok) setCachedGrammarSupport(engine, modelKey, true);
    return { response: first, usedGrammar: true, fellBack: false };
}
