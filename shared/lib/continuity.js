// Pure, per-story continuity. Everything passed in here belongs to the chat's
// metadata (including the relay's private in-memory copy for a Try).
import { normalizeTerms, stripFencedOutput, wordCount } from './text.js';
import { buildContinuityGrammar } from './gbnf.js';
export const FACT_FIELDS = ['location', 'holder', 'condition', 'mood', 'relationship', 'knowledge', 'belief', 'unaware', 'goal', 'promise', 'status'];
export const privateView = field => ['knowledge', 'belief', 'unaware'].includes(field);
const CONTINUITY_GRAMMAR = buildContinuityGrammar(FACT_FIELDS, FACT_FIELDS.filter(privateView));
export function continuityGrammar() {
    return CONTINUITY_GRAMMAR;
}
const personal = field => privateView(field) || field === 'goal';
const has = (haystack, item) => !!item && (' ' + haystack + ' ').includes(' ' + item + ' ');
const clean = s => String(s || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
function subjectTerms(subject) {
    return subject.split('/').map(s => normalizeTerms(s).replace(/^(?:the|a|an) /, ''));
}
function factId(item) {
    const terms = subjectTerms(item.subject);
    if (item.field === 'relationship') terms.sort();
    // A discovery replaces a rumour on that topic alone. Older, unlabelled
    // knowledge retains its own slot and existing pins continue to match.
    if (privateView(item.field) && normalizeTerms(item.topic)) return terms.join('/') + '|view|' + normalizeTerms(item.topic).replace(/^(?:the|a|an) /, '');
    return terms.join('/') + '|' + item.field;
}

// Only recheck earlier automatic state from this storyline. Avoid sending
// a future block, a manual correction or the text of a private belief.
function earlierTargets(state, before, evidence) {
    if (!state || !before || !evidence) return '';
    const source = normalizeTerms(evidence);
    const earlier = currentFacts({
        memories: (Array.isArray(state.memories) ? state.memories : []).filter(m => m.to < before),
        factEdits: state.factEdits?.filter(f => f.at < before),
    });
    const views = [], goals = [], ongoing = [];
    for (const f of earlier) {
        if (f.manual || !has(source, normalizeTerms(f.subject))) continue;
        if (f.field === 'goal' && goals.length < 6) goals.push(f.subject + ' goal ' + f.value.slice(0, 52));
        else if (['condition', 'holder', 'promise', 'location'].includes(f.field) && ongoing.length < 4) {
            ongoing.push(f.subject + ' ' + f.field);
        } else if (f.topic && ['unaware', 'belief'].includes(f.field) && views.length < 6 && has(source, normalizeTerms(f.topic))) {
            views.push(f.subject + ' ' + f.field + ' about ' + f.topic);
        }
        if (views.length >= 6 && goals.length >= 6 && ongoing.length >= 4) break;
    }
    const targets = [...views, ...goals, ...ongoing].slice(0, 8);
    return targets.length ? 'At the END of this block, update each changed fact below FIRST. Reuse its subject and field for a transfer, recovery or fulfilment. A revelation replaces the old belief or ignorance with knowledge. Use a separate row per witness. Keep the topic spelling. Record no unchanged rows.\n' + targets.join('\n') : '';
}

export function memoryInstructions(state, before, evidence, { json = false } = {}) {
    const targets = earlierTargets(state, before, evidence);
    const titleRule = 'a brief 3 to 5 word chapter title for this stretch (no quotes).';
    const memoryRule = (targets ? 'one or two concise sentences' : 'one to three sentences')
        + ' in the third person and past tense, naming people, specific events and important details for later recall.';
    const keysRule = 'up to six names, objects or places exactly as written';
    const arcRule = 'one brief sentence for the overall plot, preserving the decisive change or unfinished business.';
    const injuryDetail = 'exact side, body part and current state';
    const changeTopics = 'transfers, promises, secrets and conflicting goals.';
    const fieldsList = FACT_FIELDS.join(', ');
    const holderAndRel = 'Use the object for holder, both names separated by / for a relationship';
    const npcGoalRule = 'Only record established goals of individual non-player characters.';
    const truthRule = 'Keep truth separate from claims, even in';
    const confirmRule = 'Only record confirmed changes. A speaker’s claim, a direction or an attempt is not proof. Do not infer knowledge from presence.';

    if (json) {
        return [
            'Return one JSON object only: {"title":"...","memory":"...","keys":[...],"arc":"...","changes":[...]}. Derive BOTH memory and arc independently from the original passages.',
            `title: ${titleRule}`,
            `memory: ${memoryRule}`,
            `keys: ${keysRule}.`,
            `arc: ${arcRule}`,
            `changes: up to eight brief confirmed changes as objects {"subject","field","value"} (or {"subject","field","topic","value"} for knowledge/belief/unaware). Include injuries and recoveries (${injuryDetail}), ${changeTopics}`,
            `Allowed fields: ${fieldsList}. ${holderAndRel}, the obligation for a promise, and "resolved" when an NPC goal ends. ${npcGoalRule}`,
            `For knowledge, belief and unaware, set topic to a short term from keys. ${truthRule} memory and arc.`,
            `${confirmRule} Omit uncertain items and use [] if nothing changed.`,
            targets,
        ].filter(Boolean).join('\n');
    }
    return [
        'Use these separate lines, no markdown. Derive BOTH accounts independently from the original passages.',
        `Title: ${titleRule}`,
        `Memory: ${memoryRule}`,
        `Keys: ${keysRule}, separated by commas.`,
        `Arc: ${arcRule}`,
        `Then add up to eight brief changes. Begin EVERY change with "State: ". Include injuries and recoveries (person | condition | ${injuryDetail}), ${changeTopics}`,
        'State: subject | field | new value',
        `Fields: ${fieldsList}. ${holderAndRel} and the obligation for a promise. Include resolutions.`,
        `State: character | goal | their current objective, or "resolved" when achieved or abandoned. ${npcGoalRule}`,
        `For private information use these four-column formats. Use a short topic from Keys. ${truthRule} Memory and Arc.`,
        'State: person | knowledge | topic | what they witnessed or confirmed',
        'State: person | belief | topic | what they believe, and who told them (possibly a lie)',
        'State: person | unaware | topic | what they explicitly missed',
        `${confirmRule} Omit uncertain fields and skip State entirely if nothing changed.`,
        targets,
    ].filter(Boolean).join('\n');
}

function recordFactChange({ rawSubject, rawField, rawTopic, rawValue, rawJoined, source, playerMentioned, resolveName, isPlayerTerm, fallbackKeys, changes }) {
    const field = String(rawField || '').trim().toLowerCase();
    const view = privateView(field);
    if (!FACT_FIELDS.includes(field)) return;
    const subject = clean(rawSubject).split('/').map(resolveName).join('/');
    const topic = clean(rawTopic);
    if (view && (subject.includes('/') || (topic && (!normalizeTerms(topic) || topic.length > 48)))) return;
    const value = field === 'holder' ? resolveName(clean(rawValue)) : clean(rawValue);
    if (!subject || subject.length > 72 || !value || value.length > 170
        || /^(?:none|unknown|n\/a|unchanged|no change)$/i.test(value) || /[<>]/.test(rawJoined)) return;
    const names = subjectTerms(subject);
    if (!names.every(n => has(source, n) || (playerMentioned && isPlayerTerm(n)))) return;
    if (field === 'goal' && (names.length !== 1 || isPlayerTerm(names[0]) || /^(?:you|player)$/i.test(names[0]))) return;
    const item = { subject, field, value };
    if (topic) item.topic = topic;
    else if (view) {
        // Some generations omit topic on private views. Use a literal key, never guess a new topic.
        const hit = (fallbackKeys || []).map(clean).find(k => k.length <= 48 && normalizeTerms(k) !== normalizeTerms(subject)
            && has(source, normalizeTerms(k)) && has(normalizeTerms(value), normalizeTerms(k)));
        if (hit) item.topic = hit;
    }
    const id = factId(item);
    const prior = changes.get(id);
    // A missed handoff can produce both "still thinks Lee has it" and "missed the transfer".
    // Preserve the actual belief. Across blocks a newer account still replaces the old one.
    if (prior?.field === 'belief' && field === 'unaware') return;
    // A placeholder for "what they missed" isn't evidence of ignorance and must not overwrite knowledge.
    if (field === 'unaware' && (normalizeTerms(value) === 'nothing' || /\bno longer (?:unaware|ignorant)\b/i.test(value))) return;
    // One passage can establish both what a person knows and what they told someone else.
    if (field === 'knowledge' && prior?.field === field && prior.value !== value
        && prior.value.length + value.length + 3 <= 220) {
        item.value = prior.value + ' · ' + value;
    }
    changes.set(id, item);
}

function finalizeChanges(changes) {
    const rows = [...changes.values()];
    const selected = rows.filter(f => !privateView(f.field) || f.topic
        || !rows.some(other => other.topic && normalizeTerms(other.subject) === normalizeTerms(f.subject) && other.field === f.field));
    return selected.slice(0, 8);
}

const EMBEDDED_JSON_RE = /(?:^|\n)\s*\{|(?:^|[\s:(])(?:```(?:json)?\s*)?(?:\{\s*(?:"[^"\n]{1,64}"\s*:|\})|\[\s*(?:\{|"[^"\n]{1,64}"\s*[,\]]|\d+\s*,|\]))/i;

export function inspectJsonText(raw) {
    const text = stripFencedOutput(raw);
    if (!text) return { text: '', isJson: false, parsed: null };
    const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)(?:\n?```|$)/i);
    const body = fence ? fence[1].trim() : text;
    if (!/^[\[{]/.test(body) && !EMBEDDED_JSON_RE.test(text)) return { text, isJson: false, parsed: null };
    const o = body.indexOf('{'), a = body.indexOf('[');
    const start = o >= 0 && (a < 0 || o < a) ? o : a;
    const end = start >= 0 ? body.lastIndexOf(body[start] === '{' ? '}' : ']') : -1;
    if (end > start) {
        try { return { text, isJson: true, parsed: JSON.parse(body.slice(start, end + 1)) }; } catch { /* malformed/truncated */ }
    }
    return { text, isJson: true, parsed: null };
}

const noJsonText = (v) => (inspectJsonText(v).isJson ? '' : v);

function cleanTitle(raw) {
    const src = String(raw || '');
    if (src.includes('|')) return '';
    const cleaned = noJsonText(clean(src).replace(/^["'“‘`]+|["'”’`.]+$/g, '').trim());
    return cleaned && cleaned.length <= 64 && wordCount(cleaned) <= 10 ? cleaned : '';
}

function cleanArc(raw) {
    const src = String(raw || '');
    if (src.includes('|')) return '';
    const cleaned = noJsonText(clean(src));
    return cleaned && wordCount(cleaned) <= 65 ? cleaned : '';
}

// Labels keep state out of the prose even when the model omits a section.
// Accepts both structured JSON (GBNF-constrained) and legacy labeled line output.
export function readContinuity(raw, evidence, parseMemory, player = '') {
    const source = normalizeTerms(evidence);
    const playerNorm = normalizeTerms(player);
    const playerTerm = player ? subjectTerms(player)[0] : '';
    const playerMentioned = /\b(?:you|your|yourself)\b/i.test(evidence) && !!playerNorm;
    const resolveName = name => playerMentioned && /^(?:you|the player|player)$/i.test(name.trim()) ? clean(player) : name;
    const isPlayerTerm = term => !!term && (term === playerNorm || (!!playerTerm && term === playerTerm));
    const changes = new Map();
    let arc = '', title = '';
    const { text: stripped, isJson, parsed: obj } = inspectJsonText(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)
        && (typeof obj.memory === 'string' || typeof obj.text === 'string' || Array.isArray(obj.changes))) {
        const nextTitle = cleanTitle(obj.title);
        if (nextTitle) title = nextTitle;
        const nextArc = cleanArc(obj.arc);
        if (nextArc) arc = nextArc;
        const text = noJsonText(clean(obj.memory ?? obj.text ?? ''));
        const rawKeys = Array.isArray(obj.keys)
            ? obj.keys.map(k => String(k ?? '').replace(/[*_."“”]/g, '').trim()).filter(k => k.length >= 2 && k.length <= 40)
            : [];
        const keys = [...new Set(rawKeys)].slice(0, 8);
        for (const c of Array.isArray(obj.changes) ? obj.changes : []) {
            if (!c || typeof c !== 'object') continue;
            const field = String(c.field || '').trim().toLowerCase();
            if (privateView(field) && !clean(c.topic || '') && Object.hasOwn(c, 'topic')) continue;
            recordFactChange({
                rawSubject: c.subject,
                rawField: field,
                rawTopic: privateView(field) ? (c.topic || '') : '',
                rawValue: c.value,
                rawJoined: `${c.subject || ''} ${c.topic || ''} ${c.value || ''}`,
                source,
                playerMentioned,
                resolveName,
                isPlayerTerm,
                fallbackKeys: keys,
                changes,
            });
        }
        return { text, keys, arc, ...(title ? { title } : {}), changes: finalizeChanges(changes) };
    }
    if (isJson && (/^[\[{]/.test(stripped) || !/^\s*(?:[-*•]|\d+[.)])?\s*memory\s*:/im.test(stripped))) {
        return { text: '', keys: [], arc: '', changes: [] };
    }

    const prose = [];
    const output = stripped.replace(/\*\*/g, '').trim();
    for (const line of output.split('\n')) {
        if (/^\s*```/.test(line)) continue;
        // Some models omit the label on the second and following state rows.
        const match = line.match(/^\s*(?:[-*•]|\d+[.)])?\s*(title|arc|state|memory|keys)\s*:\s*(.*)$/i)
            || (arc && line.includes('|') && ['', 'state', line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')]);
        if (!match) {
            if (!arc && !line.includes('|')) prose.push(line);
            continue;
        }
        const [, label, body] = match;
        switch (label.toLowerCase()) {
            case 'title': {
                const nextTitle = cleanTitle(body);
                if (nextTitle) title = nextTitle;
                break;
            }
            case 'arc': {
                const nextArc = cleanArc(body);
                if (nextArc) arc = nextArc;
                break;
            }
            case 'state': {
                const cells = body.split('|').map(clean);
                const field = cells[1]?.toLowerCase();
                const view = privateView(field);
                if (cells.length !== 3 && !(view && cells.length === 4)) break;
                if (view && cells.length === 4 && (!normalizeTerms(cells[2]) || cells[2].length > 48)) break;
                const keysRow = prose.find(row => /^keys:/i.test(row))?.slice(5).split(',') || [];
                recordFactChange({
                    rawSubject: cells[0],
                    rawField: field,
                    rawTopic: cells.length === 4 ? cells[2] : '',
                    rawValue: cells.at(-1),
                    rawJoined: body,
                    source,
                    playerMentioned,
                    resolveName,
                    isPlayerTerm,
                    fallbackKeys: keysRow,
                    changes,
                });
                break;
            }
            default: prose.push(label + ': ' + body);
        }
    }
    const { text, keys } = parseMemory(prose.join('\n'));
    return { text, keys, arc, ...(title ? { title } : {}), changes: finalizeChanges(changes) };
}

// Initialize continuity tracking on first write, preserving any hand-authored
// summary as the anchored summaryBase so automatic compression never overwrites it.
export function startContinuity(state) {
    if (!Array.isArray(state.memories)) state.memories = [];
    if (state.continuityVersion) return;
    const text = String(state.storySummary || '').trim();
    if (text && text !== state.memories.map(m => m.text).filter(Boolean).join('\n').trim()) {
        state.summaryBase = { text, to: state.memories.at(-1)?.to ?? -1, anchored: true };
    }
    state.continuityVersion = 1;
}

export function pendingRanges(state, total, plan, chunk, lag) {
    const memories = Array.isArray(state?.memories) ? state.memories : [];
    const pending = memories.filter(m => m.dirty && m.to < total).map(m => [m.from, m.to]);
    return [...pending, ...plan(total, memories.at(-1)?.to ?? -1, chunk, lag)];
}

// A partial ten-passage block straddles the boundary. The bank bridges it
// separately instead of making the long-lived prefix grow during a scene.
export function summaryAt(state, before = Infinity) {
    if (!state?.continuityVersion) return String(state?.storySummary || '').trim();
    const memories = Array.isArray(state.memories) ? state.memories : [];
    const base = state.summaryBase;
    const digest = state.arcDigest?.to < before ? state.arcDigest : null;
    const after = base?.to ?? -1;
    const lines = [];
    for (const m of memories) {
        if (m.to <= after || m.to >= before || m.dirty || !m.text) continue;
        // A player correction is never fed into automatic compression.
        if (!m.manual && m.to <= digest?.to) continue;
        lines.push(m.arc || m.text);
    }
    // Keep all uncompressed lines available for review. Bound the prompt if
    // compression has failed or the window predates the current digest.
    if (Number.isFinite(before)) {
        let size = 0;
        for (let i = lines.length - 1; i >= 0; i--) {
            size += wordCount(lines[i]);
            if (size > 650) {
                lines.splice(0, i + 1);
                break;
            }
        }
    }
    return [base?.text, digest?.text, ...lines].filter(Boolean).join('\n').trim();
}

export function refreshRecap(state, changedFrom = Infinity) {
    if (state.arcDigest?.to >= changedFrom) delete state.arcDigest;
    if (state.summaryBase?.anchored && state.summaryBase.to >= changedFrom) delete state.summaryBase;
    state.storySummary = summaryAt(state);
    if (state.windowPin == null) delete state.promptSummary;
    else if (changedFrom < state.windowPin || typeof state.promptSummary !== 'string') {
        state.promptSummary = summaryAt(state, state.windowPin);
    }
}

export function writeManualSummary(state, text, at = (Array.isArray(state?.memories) ? state.memories : []).at(-1)?.to ?? -1) {
    startContinuity(state);
    delete state.arcDigest;
    state.summaryBase = { text: String(text), at, to: state.memories.at(-1)?.to ?? -1 };
    state.storySummary = String(text);
    if (state.windowPin != null) state.promptSummary = state.storySummary;
}

// Compress only plot lines derived from the original passages, keeping the
// detailed memory bank and player corrections out of automatic rewrites.
export function digestPlan(state, { force = false } = {}) {
    const memories = Array.isArray(state?.memories) ? state.memories : [];
    const from = state.arcDigest?.to ?? state.summaryBase?.to ?? -1;
    const rows = memories.filter(m => m.to > from && !m.dirty && !m.manual && m.text);
    const join = list => [state.arcDigest?.text, ...list.map(m => m.arc || m.text)].filter(Boolean).join('\n');
    if (rows.length >= 5 && wordCount(join(rows)) >= 520) {
        const old = rows.slice(0, -4);
        if (!memories.some(m => m.to > from && m.to <= old.at(-1).to && m.dirty)) {
            return { to: old.at(-1).to, text: join(old) };
        }
    }
    if (!force) return null;
    const anchored = Boolean(state?.summaryBase?.anchored);
    const after = anchored ? (state.summaryBase.to ?? -1) : -1;
    const auto = memories.filter(m => m.to > after && !m.dirty && !m.manual && m.text);
    if (!auto.length) return null;
    return {
        to: auto.at(-1).to,
        text: auto.map(m => m.arc || m.text).join('\n'),
        clearBase: !anchored && Boolean(state?.summaryBase),
    };
}

export function reviseMemory(state, memory, text) {
    startContinuity(state);
    memory.manual = true;
    memory.text = String(text).trim();
    memory.arc = memory.text;
    memory.changes = [];
    memory.keys = [];
    delete memory.dirty;
    refreshRecap(state, memory.from);
}

// A direct edit invalidates its own range. Deletions and forks also drop
// derived data beyond the new end, including locks from the discarded future.
export function invalidateRange(state, index, length, structural = false) {
    const memories = Array.isArray(state?.memories) ? state.memories : [];
    const stale = memories.filter(m => m.to >= length || (m.to >= index && (structural || m.from <= index)));
    const shiftedManual = structural && memories.some(m => m.manual && (m.from > index || m.to >= index));
    const shiftedFacts = structural && state?.factEdits?.some(f => f && f.at >= index && f.at > 0);
    const future = state?.factEdits?.some(f => f && f.at >= length);
    const cutSummary = (state?.summaryBase?.at ?? state?.summaryBase?.to) >= length;
    if (!stale.length && !future && !cutSummary && !shiftedFacts && !shiftedManual) return false;
    startContinuity(state);
    if (cutSummary) delete state.summaryBase;
    if (structural && Array.isArray(state.factEdits)) {
        state.factEdits = state.factEdits
            .map(f => (f && f.at >= index ? { ...f, at: Math.max(0, f.at - 1) } : f))
            .filter(f => f && f.at < length);
    } else if (future) {
        state.factEdits = state.factEdits.filter(f => f.at < length);
    }
    let first = length;
    for (const m of stale) {
        if (m.manual) {
            if (structural) {
                if (m.from > index) {
                    m.from = Math.max(0, m.from - 1);
                    m.to = Math.max(m.from, m.to - 1);
                    first = Math.min(first, m.from);
                } else if (m.to >= index && m.to > m.from) {
                    m.to = Math.max(m.from, m.to - 1);
                    first = Math.min(first, m.from);
                }
            }
            if (m.to < length) continue;
        }
        if (m.to < length && !m.text && !m.dirty && m.arc === undefined) continue;
        first = Math.min(first, m.from);
        if (m.to >= length) continue;
        Object.assign(m, { dirty: true, text: '', keys: [], changes: [], arc: '' });
    }
    state.memories = state.memories.filter(m => m.to < length);
    if (state.windowPin >= length) delete state.windowPin;
    refreshRecap(state, first);
    return true;
}

export function currentFacts(state) {
    const facts = new Map();
    const memories = Array.isArray(state?.memories) ? state.memories : [];
    for (const memory of memories) {
        if (memory.dirty || !memory.text) continue;
        for (const change of memory.changes || []) {
            const id = factId(change);
            if (change.field === 'goal' && /^(resolved|achieved|abandoned|completed|fulfilled|dropped|cancelled|canceled)[.!]?$/i.test(change.value)) {
                facts.delete(id);
            } else if (FACT_FIELDS.includes(change.field)) facts.set(id, { ...change, id, at: memory.to });
        }
    }
    for (const fact of state.factEdits || []) {
        const id = factId(fact);
        facts.set(id, { ...fact, id, manual: true });
    }
    return [...facts.values()].sort((a, b) => Number(!!b.manual) - Number(!!a.manual) || b.at - a.at);
}

export function setFact(state, subject, field, value, at, reset = false, topic = '') {
    const item = { subject: clean(subject), field, value: clean(value), at };
    if (privateView(field)) {
        const cleanTopic = clean(topic);
        if (cleanTopic) {
            item.topic = cleanTopic;
            if (!normalizeTerms(item.topic) || item.topic.length > 48) return false;
        } else if (!reset && item.value) {
            return false;
        }
    }
    if (!normalizeTerms(item.subject) || item.subject.length > 72 || item.value.length > 220
        || !FACT_FIELDS.includes(field) || !Number.isInteger(at) || at < 0) return false;
    startContinuity(state);
    const id = factId(item);
    state.factEdits = (state.factEdits || []).filter(f => factId(f) !== id);
    if (!reset) state.factEdits.push(item);
    return true;
}

// Keep the bank bounded and late in the prompt. Reserve room for a
// straddling chunk even if none of its keywords happen to match this turn.
export function continuityBank(state, before, summary, recent, focus, select, maxWords = 450, player = '') {
    const latestAt = (state.memories || []).reduce((hi, m) => (Number.isInteger(m?.to) && m.to > hi ? m.to : hi), before);
    const withPlayer = s => normalizeTerms(s) + (player && /\b(?:you|your|yourself)\b/i.test(s || '') ? ' ' + normalizeTerms(player) : '');
    const move = withPlayer(focus), scene = withPlayer(recent);
    // Physical details can be the whole question ("Which wrist?").
    // Only match current, public condition values. Never search a private
    // belief or knowledge value to decide whose information to include.
    const parts = new Set(move.match(/\b(?:ankle|arm|chest|ear|elbow|eye|face|finger|foot|hand|head|hip|jaw|knee|leg|neck|nose|rib|shoulder|thumb|toe|wrist)s?\b/g)?.map(s => s.replace(/s$/, '')) || []);
    const score = f => {
        const subjects = subjectTerms(f.subject);
        // Match the holder too, but never make a bystander's name in a
        // secret enough to summon somebody else's private knowledge.
        const holder = f.field === 'holder' ? normalizeTerms(f.value) : '';
        const about = text => subjects.some(s => has(text, s)) || has(text, holder);
        const condition = f.field === 'condition' && parts.size && normalizeTerms(f.value);
        const detail = condition && condition.split(' ').some(word => parts.has(word.replace(/s$/, '')));
        const priority = about(move) ? 4 : detail ? 3 : about(scene) ? 2 : 0;
        if (!priority && personal(f.field)) return 0;
        // A long-running character can have far more topics than fit. The
        // question names which one matters. Match the owner first so a
        // topic alone can never pull in a bystander's private information.
        const topic = f.topic && normalizeTerms(f.topic).replace(/^(?:the|a|an) /, '');
        const relevance = topic && has(move, topic) ? 10 : topic && has(scene, topic) ? 2 : 0;
        if (personal(f.field) && priority === 2 && !relevance && !f.manual && f.at < latestAt - 20) return 0;
        return priority + relevance + (f.manual ? 8 : 0);
    };
    const lines = [], ids = [], facts = [];
    let left = maxWords;
    const usable = state.memories.filter(m => m.text && !m.dirty && m.from < before && !summary.includes(m.text));
    const bridge = usable.find(m => m.from < before && m.to >= before);
    if (bridge) {
        const limit = Math.floor(maxWords / 2);
        const detail = wordCount(bridge.text) <= limit ? bridge.text : bridge.arc || bridge.text;
        const excerpt = detail.split(/\s+/).slice(-limit).join(' ');
        lines.push('- At the transition: ' + excerpt);
        ids.push(bridge.id);
        left -= wordCount(excerpt) + 4;
    }
    const ranked = currentFacts(state).filter(f => f.value && (f.manual || f.field !== 'mood' || f.at >= before - 10))
        .map(f => ({ f, score: score(f) })).filter(x => x.score).sort((a, b) => b.score - a.score);
    let size = 0;
    for (const { f } of ranked) {
        const line = '- ' + f.subject + ' · ' + f.field + (f.topic ? ' (' + f.topic + ')' : '') + (f.manual ? ' (player correction)' : '') + ' — ' + f.value;
        const cost = wordCount(line);
        if (cost + size > Math.min(148, left - 30)) continue;
        facts.push(line);
        size += cost;
    }
    if (facts.length) left -= size + 30;
    const picked = select(usable.filter(m => m !== bridge), recent, before, { focus, maxWords: Math.max(0, left - 5) });
    for (const m of picked) {
        lines.push('- ' + m.text);
        ids.push(m.id);
    }
    if (facts.length) lines.push("[Newer events supersede old state. Respect corrections and cards. Characters act on what they know or believe, within the current scene's mood and pace. Background goals do not require immediate action or conflict. Keep secrets until learned.]", ...facts);
    return { ids, body: lines.join('\n') };
}

