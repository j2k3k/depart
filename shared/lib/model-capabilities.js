/**
 * Modular, capability-driven model detection and declarative prompt format adapters.
 *
 * Resolution order (highest priority first):
 *  1. Explicit overrides from `model-profiles.json` (`DEPART_MODEL_PROFILES`)
 *  2. Live GGUF `chat_template` metadata from KoboldCpp / llama-server `/props` (works for ANY filename)
 *  3. Generic family fallback from model name (used only when `/props` is unavailable)
 *
 * Renders structured Turn IR (`{ turns: [{ role, content, stable? }], tailText, hadEmptyThink }`)
 * directly per model family without ChatML compile-then-reparse overhead.
 *
 * Zero DOM or Node dependencies — runs identically on server and browser.
 */

import { compileSafeUserRegex } from './text.js';

export const GEMMA_STOPS = ['<turn|>', '<|turn>', '<eos>'];
export const LLAMA3_STOPS = ['<|eot_id|>', '<|end_of_text|>'];
export const CHATML_STOPS = ['<|im_end|>'];
export const MISTRAL_STOPS = ['</s>', '[INST]'];

const CHATML_START = '<|im_start|>';
const CHATML_END = '<|im_end|>';
const CHATML_ASSISTANT = '<|im_start|>assistant\n';
const GEMMA_MODEL = '<|turn>model\n';
const GEMMA_EMPTY_THOUGHT = '<|channel>thought\n<channel|>';
const QWEN4_HEADER = '<|im_start|>system\nReasoning effort is set to off.<|im_end|>\n';
const QWEN4_EMPTY = '<think></think>';

const QWEN4_SAMPLERS = {
    moderate: {
        temperature: 0.8, top_p: 0.9, top_k: 40, min_p: 0.03, presence_penalty: 0.2,
        repetition_penalty: 1.02, dry_multiplier: 0.6, dry_allowed_length: 3,
    },
    official: {
        temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5,
        repetition_penalty: 1, dry_multiplier: 0,
    },
};

export function applyQwen4Sampling(data, profile) {
    if (!Object.hasOwn(QWEN4_SAMPLERS, profile) || !['koboldcpp', 'openai-compat'].includes(data?.api_type)
        || typeof data.prompt !== 'string' || !data.prompt.startsWith(QWEN4_HEADER)
        || !data.prompt.endsWith(CHATML_ASSISTANT + QWEN4_EMPTY)) return;
    const values = QWEN4_SAMPLERS[profile];
    if (data.api_type === 'openai-compat') {
        Object.assign(data, {
            temperature: values.temperature, top_p: values.top_p, top_k: values.top_k, min_p: values.min_p,
            presence_penalty: values.presence_penalty, repeat_penalty: values.repetition_penalty,
            frequency_penalty: 0, dry_multiplier: values.dry_multiplier,
            ...(values.dry_multiplier > 0 ? { dry_allowed_length: values.dry_allowed_length } : {}),
        });
        return;
    }
    Object.assign(data, values, {
        rep_pen: values.repetition_penalty, repeat_penalty: values.repetition_penalty,
        frequency_penalty: 0, xtc_probability: 0, dynamic_temperature: false,
    });
}

/**
 * Returns `llama-server` multi-slot KV isolation parameters strictly gated on
 * `apiType === 'openai-compat'` and positive `/props` `total_slots`.
 * Never injects `id_slot` or `cache_prompt` on KoboldCpp, Ollama, or LM Studio.
 */
export function llamaSlotParams({ apiType = 'koboldcpp', totalSlots = 0, faithful = false } = {}) {
    if (apiType !== 'openai-compat') return {};
    const slots = Number(totalSlots) || 0;
    if (slots >= 2) return faithful ? { id_slot: 1, cache_prompt: false } : { id_slot: 0, cache_prompt: true };
    if (slots === 1) return { cache_prompt: !faithful };
    return {};
}

export function normalizeModelName(raw) {
    return String(raw || '').trim().replace(/^koboldcpp\//i, '');
}

const CHATML_CTRL_RE = /<(?=\|im_(?:start|end)\|>)/g;
const GEMMA4_CTRL_RE = /<(?=\|(?:turn|channel|think)\|?>|(?:turn|channel)\|>|(?:bos|eos)>)/g;
const LLAMA3_CTRL_RE = /<(?=\|(?:start_header_id|end_header_id|eot_id|eom_id|end_of_text|begin_of_text)\|>)/g;
const MISTRAL_EOS_RE = /<(?=\/?s>)/g;
const MISTRAL_INST_RE = /\[(?=\/?INST\])/g;

/**
 * Canonical control-token escaper for untrusted prose, Story Cards, summaries, and user input.
 * Always neutralizes ChatML delimiters; additionally escapes format-specific markers for
 * Gemma 4, Llama 3, and Mistral (or all families when `promptFormat` is omitted / `'all'`).
 */
export function escapeControlTokens(text, promptFormat = 'all') {
    let out = String(text ?? '').replace(CHATML_CTRL_RE, '< ');
    const fmt = String(promptFormat || 'all').toLowerCase();
    if (fmt === 'gemma4' || fmt === 'all') {
        out = out.replace(GEMMA4_CTRL_RE, '< ');
    }
    if (fmt === 'llama3' || fmt === 'all') {
        out = out.replace(LLAMA3_CTRL_RE, '< ');
    }
    if (fmt === 'mistral' || fmt === 'all') {
        out = out.replace(MISTRAL_EOS_RE, '< ').replace(MISTRAL_INST_RE, '[ ');
    }
    return out;
}

/** Joins turns linearly while capturing the exact char offset right before the first unstable turn. */
function renderLinearTurns(turns, formatOne, initial = '') {
    let out = initial;
    let stablePrefixEnd = null;
    let hitUnstable = false;
    for (const t of turns) {
        if (t.stable === false && !hitUnstable) {
            hitUnstable = true;
            stablePrefixEnd = out.length > 0 ? out.length : null;
        }
        out += formatOne(t);
    }
    if (!hitUnstable && out.length > 0) stablePrefixEnd = out.length;
    return { out, stablePrefixEnd };
}

function renderChatMLTurns(ir, { skipThinking = true, thinkingStyle = 'none', emptyThinkText = '<think>\n\n</think>\n\n' } = {}) {
    const { out, stablePrefixEnd } = renderLinearTurns(
        ir.turns,
        t => `${CHATML_START}${t.role}\n${escapeControlTokens(t.content, 'chatml')}${CHATML_END}\n`,
    );
    const openRole = ir.tailRole || 'assistant';
    const safeTail = escapeControlTokens(ir.tailText || '', 'chatml');
    const emptyThink = openRole === 'assistant' && !ir.isContinue
        && (ir.hadEmptyThink || (!safeTail && skipThinking && thinkingStyle !== 'none'))
        ? emptyThinkText
        : '';
    const tail = `${CHATML_START}${openRole}\n${emptyThink}${safeTail}`;
    return { prompt: out + tail, stablePrefixEnd };
}

function renderGemma4Turns(ir, { skipThinking = false, allowThought = true } = {}) {
    const merged = [];
    for (const t of ir.turns) {
        const role = t.role === 'assistant' ? 'model' : t.role;
        let body = String(t.content ?? '');
        // Gemma's template excludes previous model thought channels from history.
        if (role === 'model' && body.includes('<|channel>')) {
            body = body.split('<channel|>').map(part => part.split('<|channel>')[0]).join('');
        }
        body = escapeControlTokens(body.trim(), 'gemma4');
        const stable = t.stable !== false;
        if (role === 'model' && merged.at(-1)?.role === role) {
            merged.at(-1).body += '\n\n' + body;
            if (!stable) merged.at(-1).stable = false;
        } else {
            merged.push({ role, body, stable });
        }
    }
    const { out, stablePrefixEnd } = renderLinearTurns(merged, m => `<|turn>${m.role}\n${m.body}<turn|>\n`);
    const openRole = ir.tailRole && ir.tailRole !== 'assistant' ? ir.tailRole : 'model';
    const thought = openRole === 'model' && allowThought && (skipThinking || ir.hadEmptyThink) ? GEMMA_EMPTY_THOUGHT : '';
    return { prompt: out + `<|turn>${openRole}\n` + thought + escapeControlTokens(ir.tailText || '', 'gemma4'), stablePrefixEnd };
}

function renderQwen4Turns(ir) {
    const first = ir.turns[0];
    const hasHeader = first?.role === 'system' && String(first.content ?? '') === 'Reasoning effort is set to off.';
    const { out, stablePrefixEnd } = renderLinearTurns(ir.turns, (t) => {
        const safe = escapeControlTokens(t.content, 'qwen4');
        if (t.role === 'assistant') {
            const body = safe.trim();
            return `${CHATML_ASSISTANT}${body.startsWith('<think>') ? '' : QWEN4_EMPTY}${body}${CHATML_END}\n`;
        }
        return `${CHATML_START}${t.role}\n${safe}${CHATML_END}\n`;
    }, hasHeader ? '' : QWEN4_HEADER);
    const tailRaw = escapeControlTokens(ir.tailText || '', 'qwen4');
    const tail = tailRaw ? (tailRaw.startsWith('<think>') ? tailRaw : QWEN4_EMPTY + tailRaw) : QWEN4_EMPTY;
    return { prompt: out + CHATML_ASSISTANT + tail, stablePrefixEnd };
}

function renderLlama3Turns(ir, { skipThinking = true, thinkingStyle = 'none' } = {}) {
    const { out, stablePrefixEnd } = renderLinearTurns(
        ir.turns,
        t => `<|start_header_id|>${t.role}<|end_header_id|>\n\n${escapeControlTokens(String(t.content ?? '').trim(), 'llama3')}<|eot_id|>`,
    );
    const openRole = ir.tailRole || 'assistant';
    const prefill = (!ir.isContinue && openRole === 'assistant' && skipThinking && thinkingStyle === 'think')
        ? '<think>\n</think>\n'
        : '';
    return {
        prompt: `${out}<|start_header_id|>${openRole}<|end_header_id|>\n\n${prefill}${escapeControlTokens(ir.tailText || '', 'llama3')}`,
        stablePrefixEnd,
    };
}

function renderMistralTurns(ir, { skipThinking = true, thinkingStyle = 'none' } = {}) {
    let out = '';
    let stablePrefixEnd = null;
    let hitUnstable = false;
    let pendingSys = [];
    let pendingUnstable = false;
    const markCut = () => {
        if (hitUnstable) return;
        hitUnstable = true;
        if (out.length > 0) stablePrefixEnd = out.length;
    };
    const flushSys = () => {
        if (!pendingSys.length) return;
        if (pendingUnstable) markCut();
        out += `[INST] ${pendingSys.join('\n\n')} [/INST]`;
        pendingSys = [];
        pendingUnstable = false;
    };
    for (const t of ir.turns) {
        const clean = escapeControlTokens(String(t.content ?? '').trim(), 'mistral');
        const unstable = t.stable === false;
        if (t.role === 'system') {
            if (unstable && !pendingSys.length) markCut();
            if (unstable) pendingUnstable = true;
            pendingSys.push(clean);
        } else if (t.role === 'user') {
            if (unstable || pendingUnstable) markCut();
            out += `[INST] ${[...pendingSys, clean].filter(Boolean).join('\n\n')} [/INST]`;
            pendingSys = [];
            pendingUnstable = false;
        } else {
            flushSys();
            if (unstable) markCut();
            out += `${clean}</s>`;
        }
    }
    flushSys();
    if (!hitUnstable && out.length > 0) stablePrefixEnd = out.length;
    const prefill = (!ir.isContinue && skipThinking && thinkingStyle === 'think') ? '<think>\n</think>\n' : '';
    return { prompt: out + prefill + escapeControlTokens(ir.tailText || '', 'mistral'), stablePrefixEnd };
}

const formatChatMlTurnSnippet = (role, content) => `${CHATML_START}${role}\n${content}${CHATML_END}\n`;
const formatChatMlHelper = (sys, content, caps) => ({
    prompt: `${CHATML_START}system\n${sys}${CHATML_END}\n${CHATML_START}user\n${content}${CHATML_END}\n${CHATML_ASSISTANT}${caps?.thinkingStyle === 'none' ? '' : '<think>\n</think>\n'}`,
    stop: [...CHATML_STOPS],
});

/**
 * Declarative Model Family Registry — single source of truth for template detection,
 * name fallbacks, stops, Turn IR rendering, helper formatting, and KV pre-read slicing.
 */
const MODEL_FAMILIES = Object.freeze({
    gemma4: {
        id: 'gemma4',
        label: 'Gemma 4',
        defaultThinkingStyle: 'gemma_channel',
        stops: GEMMA_STOPS,
        extraStops: GEMMA_STOPS,
        nameRe: /^(?:glistening[-_ ]?gem|gemma[-_ ]?4)(?:[-_.]|$)/i,
        matchTemplate: (tpl) => (tpl.includes('<|turn>') && tpl.includes('<turn|>')
            ? { thinkingStyle: tpl.includes('<|channel>thought') ? 'gemma_channel' : 'none' }
            : null),
        render: (ir, opts) => {
            const allowThought = opts.thinkingStyle !== 'none';
            return renderGemma4Turns(ir, { skipThinking: Boolean(opts.skipThinking) && allowThought, allowThought });
        },
        formatTurnSnippet: (role, content) => `<|turn>${role === 'assistant' ? 'model' : role}\n${content}<turn|>\n`,
        formatHelper: (sys, content, caps) => ({
            prompt: `<|turn>system\n${sys}<turn|>\n<|turn>user\n${content}<turn|>\n${GEMMA_MODEL}${caps?.thinkingStyle === 'none' ? '' : GEMMA_EMPTY_THOUGHT}`,
            stop: [...GEMMA_STOPS],
        }),
        preReadSequences: (prompt) => (prompt?.startsWith('<|turn>') ? ['<|turn>user', GEMMA_MODEL.trimEnd(), '<|turn>system'] : null),
        preReadSuffix: (prompt) => {
            if (!prompt?.startsWith('<|turn>')) return '';
            if (prompt.endsWith(GEMMA_MODEL + GEMMA_EMPTY_THOUGHT)) return GEMMA_MODEL + GEMMA_EMPTY_THOUGHT;
            return prompt.endsWith(GEMMA_MODEL) ? GEMMA_MODEL : '';
        },
    },
    qwen4: {
        id: 'qwen4',
        label: 'Qwen 4',
        defaultThinkingStyle: 'think',
        stops: CHATML_STOPS,
        extraStops: [],
        nameRe: /^qwen4(?:[-_.]|$)/i,
        matchTemplate: (tpl) => (tpl.includes(CHATML_START) && /Reasoning effort is set to off/i.test(tpl)
            ? { thinkingStyle: 'think' }
            : null),
        render: (ir, opts) => (opts.skipThinking && opts.qwen4Profile !== 'standard' ? renderQwen4Turns(ir) : null),
        formatTurnSnippet: formatChatMlTurnSnippet,
        formatHelper: formatChatMlHelper,
    },
    llama3: {
        id: 'llama3',
        label: 'Llama 3',
        defaultThinkingStyle: 'none',
        stops: LLAMA3_STOPS,
        extraStops: LLAMA3_STOPS,
        nameRe: /^llama[-_ ]?[34](?:[-_.]|$)/i,
        matchTemplate: (tpl) => (tpl.includes('<|start_header_id|>') && tpl.includes('<|eot_id|>')
            ? { thinkingStyle: tpl.includes('<think>') ? 'think' : 'none' }
            : null),
        render: (ir, opts) => renderLlama3Turns(ir, opts),
        formatTurnSnippet: (role, content) => `<|start_header_id|>${role}<|end_header_id|>\n\n${content}<|eot_id|>`,
        formatHelper: (sys, content, caps) => ({
            prompt: `<|start_header_id|>system<|end_header_id|>\n\n${sys}<|eot_id|><|start_header_id|>user<|end_header_id|>\n\n${content}<|eot_id|><|start_header_id|>assistant<|end_header_id|>\n\n${caps?.thinkingStyle === 'think' ? '<think>\n</think>\n' : ''}`,
            stop: [...LLAMA3_STOPS],
        }),
        preReadSequences: (prompt) => (typeof prompt === 'string' && prompt.startsWith('<|start_header_id|>')
            ? ['<|start_header_id|>user<|end_header_id|>', '<|start_header_id|>assistant<|end_header_id|>', '<|start_header_id|>system<|end_header_id|>']
            : null),
        preReadSuffix: (prompt) => {
            if (typeof prompt !== 'string' || !prompt.startsWith('<|start_header_id|>')) return '';
            const head = '<|start_header_id|>assistant<|end_header_id|>\n\n';
            if (prompt.endsWith(head + '<think>\n</think>\n')) return head + '<think>\n</think>\n';
            return prompt.endsWith(head) ? head : '';
        },
    },
    mistral: {
        id: 'mistral',
        label: 'Mistral',
        defaultThinkingStyle: 'none',
        stops: MISTRAL_STOPS,
        extraStops: MISTRAL_STOPS,
        nameRe: /^(?:mistral|ministral|mixtral)(?:[-_.]|$)/i,
        matchTemplate: (tpl) => (tpl.includes('[INST]') && tpl.includes('[/INST]')
            ? { thinkingStyle: tpl.includes('<think>') ? 'think' : 'none' }
            : null),
        render: (ir, opts) => renderMistralTurns(ir, opts),
        formatTurnSnippet: (role, content) => (role === 'assistant' ? `${content}</s>` : `[INST] ${content} [/INST]`),
        formatHelper: (sys, content, caps) => ({
            prompt: `[INST] ${sys}\n\n${content} [/INST]${caps?.thinkingStyle === 'think' ? '<think>\n</think>\n' : ''}`,
            stop: [...MISTRAL_STOPS],
        }),
        preReadSequences: (prompt) => (typeof prompt === 'string' && prompt.startsWith('[INST]') ? ['[INST]'] : null),
    },
    chatml: {
        id: 'chatml',
        label: 'ChatML',
        defaultThinkingStyle: 'think',
        stops: CHATML_STOPS,
        extraStops: [],
        nameRe: null,
        matchTemplate: (tpl) => (tpl.includes(CHATML_START)
            ? { thinkingStyle: tpl.includes('<think>') ? 'think' : 'none' }
            : null),
        render: null,
        formatTurnSnippet: formatChatMlTurnSnippet,
        formatHelper: formatChatMlHelper,
    },
});

const TEMPLATE_ORDER = [MODEL_FAMILIES.gemma4, MODEL_FAMILIES.qwen4, MODEL_FAMILIES.chatml, MODEL_FAMILIES.llama3, MODEL_FAMILIES.mistral];
const NAME_ORDER = [MODEL_FAMILIES.gemma4, MODEL_FAMILIES.qwen4, MODEL_FAMILIES.llama3, MODEL_FAMILIES.mistral];

function familyFor(promptFormat) {
    return MODEL_FAMILIES[promptFormat] || MODEL_FAMILIES.chatml;
}

function customStopsFor(capabilities, fam) {
    if (Array.isArray(capabilities?.customStopStrings)) return capabilities.customStopStrings.filter(Boolean);
    if (Array.isArray(capabilities?.stopStrings)) return capabilities.stopStrings.filter(s => s && !fam.stops.includes(s));
    return [];
}

/** Formats a single structured turn snippet in the target family's syntax for accurate token budgeting. */
export function formatTurnSnippet(role, content, capabilities) {
    return familyFor(capabilities?.promptFormat || 'chatml').formatTurnSnippet(role, String(content ?? ''));
}

/** Safely matches a model name against declarative profile rules from model-profiles.json. */
export function matchModelProfile(modelName, profiles) {
    const clean = normalizeModelName(modelName);
    const defaults = profiles?.defaults && typeof profiles.defaults === 'object' ? profiles.defaults : {};
    const rules = Array.isArray(profiles?.models) ? profiles.models : [];
    let matched = null;
    for (const rule of rules) {
        if (!rule || typeof rule !== 'object' || !rule.match) continue;
        const re = compileSafeUserRegex(String(rule.match), 'i', 200);
        if (clean && re && re.test(clean)) {
            matched = rule;
            break;
        }
    }
    const launch = {
        ...(defaults.launch && typeof defaults.launch === 'object' ? defaults.launch : {}),
        ...(matched?.launch && typeof matched.launch === 'object' ? matched.launch : {}),
    };
    return { ...defaults, ...(matched || {}), launch, _profileName: matched?.name ? String(matched.name) : '' };
}

/** Detects chat template family purely from a GGUF Jinja `chat_template` string. */
export function detectTemplateFormat(chatTemplate) {
    const tpl = String(chatTemplate || '');
    if (!tpl) return null;
    for (const fam of TEMPLATE_ORDER) {
        const hit = fam.matchTemplate(tpl);
        if (hit) return { promptFormat: fam.id, thinkingStyle: hit.thinkingStyle, label: fam.label };
    }
    return null;
}

/** Detects the rendered prompt family from its opening prefix and/or closing turn marker. */
export function detectPromptFormat(head = '', closeMarker = '') {
    const h = String(head || '');
    const c = String(closeMarker || '');
    if (c.startsWith('<turn|>') || h.startsWith('<|turn>')) return 'gemma4';
    if (c.startsWith('<|eot_id|>') || h.startsWith('<|start_header_id|>')) return 'llama3';
    if (c.includes('[/INST]') || c.startsWith('</s>') || h.startsWith('[INST]')) return 'mistral';
    return 'chatml';
}

/**
 * Resolves full model capabilities from live GGUF template metadata, declarative profiles,
 * and offline name fallbacks.
 */
export function detectModelCapabilities({
    modelName = '',
    chatTemplate = '',
    nCtx = 0,
    totalSlots = 0,
    profiles = null,
} = {}) {
    const clean = normalizeModelName(modelName);
    const rule = matchModelProfile(clean, profiles);
    const tplHit = detectTemplateFormat(chatTemplate);

    let promptFormat = 'chatml';
    let thinkingStyle = 'think';
    let source = 'default';

    if (typeof rule.promptFormat === 'string' && rule.promptFormat) {
        promptFormat = rule.promptFormat.toLowerCase();
        thinkingStyle = rule.thinkingStyle || familyFor(promptFormat).defaultThinkingStyle;
        source = 'profile';
    } else if (tplHit) {
        promptFormat = tplHit.promptFormat;
        thinkingStyle = rule.thinkingStyle || tplHit.thinkingStyle;
        source = 'template';
    } else {
        for (const fam of NAME_ORDER) {
            if (fam.nameRe?.test(clean)) {
                promptFormat = fam.id;
                thinkingStyle = fam.defaultThinkingStyle;
                source = 'name';
                break;
            }
        }
    }

    if (typeof rule.thinkingStyle === 'string' && rule.thinkingStyle) thinkingStyle = rule.thinkingStyle;

    const fam = familyFor(promptFormat);
    const extraStops = Array.isArray(rule.stopStrings) ? rule.stopStrings.filter(Boolean) : [];
    const ctxNum = Number(nCtx) || 0;
    const slotNum = Number.isInteger(Number(totalSlots)) && Number(totalSlots) > 0 ? Number(totalSlots) : 0;

    return {
        modelName: clean,
        promptFormat,
        thinkingStyle,
        kvBorrow: rule.kvBorrow !== undefined ? !!rule.kvBorrow : true,
        kvMinTokens: Number.isInteger(rule.kvMinTokens) && rule.kvMinTokens > 0 ? rule.kvMinTokens : 2048,
        kvMaxStateGiB: Number.isFinite(rule.kvMaxStateGiB) && rule.kvMaxStateGiB > 0 ? rule.kvMaxStateGiB : 5,
        kvReserveGiB: Number.isFinite(rule.kvReserveGiB) && rule.kvReserveGiB >= 0 ? rule.kvReserveGiB : 2.25,
        inlineLore: rule.inlineLore !== undefined ? !!rule.inlineLore : (promptFormat === 'gemma4'),
        storyBuffer: rule.storyBuffer !== undefined ? !!rule.storyBuffer : (promptFormat === 'gemma4' || ctxNum >= 24576),
        skipWarmPreRead: rule.skipWarmPreRead !== undefined ? !!rule.skipWarmPreRead : (promptFormat === 'gemma4'),
        tokenizerKind: typeof rule.tokenizerKind === 'string' && rule.tokenizerKind ? rule.tokenizerKind : null,
        stopStrings: [...new Set([...fam.stops, ...extraStops])],
        customStopStrings: [...new Set(extraStops)],
        launch: rule.launch || {},
        source,
        label: rule.label || fam.label,
        profileName: rule._profileName || '',
        nCtx: ctxNum,
        ...(slotNum > 0 ? { totalSlots: slotNum } : {}),
    };
}

/**
 * Renders structured Turn IR directly to the target model family's native prompt format.
 * Returns `{ prompt, stablePrefixEnd, extraStops, appliedFormat }`.
 */
export function renderPromptTurns(ir, capabilities, {
    skipThinking = true,
    qwen4Profile = 'default',
    emptyThinkText = '<think>\n\n</think>\n\n',
} = {}) {
    const fam = familyFor(capabilities?.promptFormat || 'chatml');
    const customStops = customStopsFor(capabilities, fam);
    const thinkingStyle = capabilities?.thinkingStyle ?? fam.defaultThinkingStyle;

    if (fam.render) {
        const rendered = fam.render(ir, { skipThinking, thinkingStyle, qwen4Profile });
        if (rendered) {
            return {
                prompt: rendered.prompt,
                stablePrefixEnd: rendered.stablePrefixEnd,
                extraStops: [...new Set([...fam.extraStops, ...customStops])],
                appliedFormat: fam.id,
            };
        }
    }

    const rendered = renderChatMLTurns(ir, { skipThinking, thinkingStyle, emptyThinkText });
    return {
        prompt: rendered.prompt,
        stablePrefixEnd: rendered.stablePrefixEnd,
        extraStops: [...new Set(customStops)],
        appliedFormat: 'chatml',
    };
}

/** Builds a single-turn system+user helper prompt (e.g. voice casting / design) for ANY model format. */
export function formatHelperPrompt(capabilities, { systemPrompt = '', prompt = '' } = {}) {
    const fam = familyFor(capabilities?.promptFormat || 'chatml');
    const escapeText = (s) => escapeControlTokens(s, 'all').replace(/<(?=\/?think>)/gi, '< ');
    const out = fam.formatHelper(escapeText(systemPrompt), escapeText(prompt), capabilities);
    const capsStops = Array.isArray(capabilities?.stopStrings) ? capabilities.stopStrings.filter(Boolean) : [];
    return { ...out, stop: [...new Set([...(out.stop || []), ...capsStops])] };
}

/** Detects turn boundary sequences for KV pre-read prefix slicing on any supported prompt format. */
export function promptPreReadSequences(prompt) {
    for (const fam of [MODEL_FAMILIES.gemma4, MODEL_FAMILIES.llama3, MODEL_FAMILIES.mistral]) {
        const seqs = fam.preReadSequences?.(prompt);
        if (seqs) return seqs;
    }
    return ['<|im_start|>user', '<|im_start|>assistant', '<|im_start|>system'];
}

/** Returns the matching generation tail suffix for a 1-token pre-read prompt. */
export function promptPreReadSuffix(prompt) {
    for (const fam of [MODEL_FAMILIES.gemma4, MODEL_FAMILIES.llama3]) {
        const suffix = fam.preReadSuffix?.(prompt);
        if (suffix) return suffix;
    }
    return '';
}

export function isModelFamily(promptFormat, state, onlineStatus) {
    if (state?.switching) return false;
    if (state?.capabilities?.promptFormat) return state.capabilities.promptFormat === promptFormat;
    if (typeof state?.chatTemplate === 'string' && state.chatTemplate) {
        return detectTemplateFormat(state.chatTemplate)?.promptFormat === promptFormat;
    }
    const name = normalizeModelName(state?.current || onlineStatus || '');
    return !!familyFor(promptFormat).nameRe?.test(name);
}
