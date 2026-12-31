/**
 * Standalone AI Story Card Writer/Refresh, Memory & Summary Continuity Worker,
 * Suggested Story Cards, and pure-vanilla World State Fact Editor (zero jQuery).
 *
 * Try safety:
 *  - Every AI call goes through `runFaithfulHelper` with `preserveStory: true` and `tryContext`
 *    when inside a Try so KoboldCpp KV slots stay isolated and never persist to disk.
 *  - Memories, fact edits, and dismissed suggestions live in `chat_metadata.depart`,
 *    which saves ONLY to RAM inside a Try.
 */
import { escapeHtml, classifyMessage, defaultTriggers, stripThinkingTags } from '../../shared/lib/text.js';
import {
    cardSources,
    buildCardRequest,
    createDefaultCardEntry,
    nextCardUid,
    readCardDraft,
    cardTopics,
    DEPTHS,
} from '../../shared/lib/cards.js';
import {
    MEMORY_CHUNK,
    MEMORY_LAG,
    FACT_FIELDS,
    privateView,
    findStoryNames,
    cardNames,
    planMemoryChunks,
    pendingRanges,
    MEMORY_REPLY_TOKENS,
    parseMemoryOutput,
    memoryInstructions,
    readContinuity,
    startContinuity,
    refreshRecap,
    sanitizeRecapProse,
    digestPlan,
    reviseMemory,
    invalidateRange,
    currentFacts,
    setFact,
    memorizedThrough as calcMemorizedThrough,
} from '../../shared/lib/memory.js';
import { transactMeta } from './persistence.js';

export function createContinuityController({
    store,
    toast,
    runFaithfulHelper,
    persistStory,
    onRenderTools,
    reportEvent = () => {},
}) {
    let memoryBusy = false;
    let memoryProgress = '';

    function ensureMetaArrays(meta = store.getMeta()) {
        if (!Array.isArray(meta.memories)) meta.memories = [];
        if (!Array.isArray(meta.factEdits)) meta.factEdits = [];
        return meta;
    }

    /* -------------------------------------------------------------- */
    /* AI Story Card Writer / Refresh                                 */
    /* -------------------------------------------------------------- */
    async function draftCardWithAi(entry, { mode = 'draft', depth = 'standard', focus = [], instructions = '', creative = false } = {}) {
        if (store.state.generating.active) {
            throw new Error('Wait for the current turn to finish.');
        }
        const { session } = store.state;
        const gen = session.generation;
        const meta = ensureMetaArrays();
        const messages = store.getMessages();
        const player = meta.playerName || store.activeSettings().userName || 'the player';
        const guide = { depth, focus, instructions, creative };

        const sources = cardSources(entry, messages, meta.memories, guide, meta.storySummary || '');
        const req = buildCardRequest({
            entry,
            guide,
            mode,
            sources,
            player,
            essentials: meta.essentials || '',
        });

        reportEvent('cards', `card_ai_${mode}`);
        const raw = await runFaithfulHelper({
            systemPrompt: req.systemPrompt,
            prompt: req.prompt,
            responseLength: req.responseLength || 950,
        });
        if (!store.isCurrent(gen)) return null;
        const draft = readCardDraft(raw, entry, mode);
        if (!draft) throw new Error('Not enough story evidence yet to draft this card.');
        return draft;
    }

    /* -------------------------------------------------------------- */
    /* Suggested Story Cards                                          */
    /* -------------------------------------------------------------- */
    let suggestedCacheKey = '';
    let suggestedCache = [];

    function getSuggestedCards(limit = 6) {
        const { session } = store.state;
        const meta = ensureMetaArrays();
        const messages = store.getMessages();
        if (messages.length < 4) return [];

        const existingEntries = typeof store.getAllBookEntries === 'function'
            ? store.getAllBookEntries().map(r => r.entry)
            : Object.values(session.bookData?.entries || {});
        const exclude = [
            meta.playerName,
            store.activeSettings().userName,
            session.character?.name,
            ...existingEntries.flatMap(e => [e.comment, ...(e.key || [])]),
        ].filter(Boolean);
        const extraStamps = session.extraBooksData instanceof Map
            ? [...session.extraBooksData.entries()].map(([k, v]) => `${k}:${v?.stamp || ''}`).join(',')
            : '';
        const cacheKey = [
            session.generation,
            session.stamp || '',
            session.linesRev || 0,
            messages.length,
            messages.at(-1)?.mes?.length || 0,
            session.bookStamp || '',
            session.bookRev || 0,
            extraStamps,
            (meta.dismissedSuggestions || []).join('\x00'),
            exclude.join('\x00'),
            limit,
        ].join('|');
        if (cacheKey === suggestedCacheKey) return suggestedCache;

        const known = new Set();
        for (const e of existingEntries) {
            for (const n of cardNames(e)) known.add(n);
        }
        for (const d of meta.dismissedSuggestions || []) known.add(String(d).toLowerCase());

        suggestedCache = findStoryNames(messages, exclude, 3)
            .filter(item => !known.has(item.name.toLowerCase()))
            .slice(0, limit);
        suggestedCacheKey = cacheKey;
        return suggestedCache;
    }

    async function dismissSuggestion(name) {
        const clean = String(name || '').trim();
        if (!clean) return;
        const out = await transactMeta(store, persistStory, (meta) => {
            ensureMetaArrays(meta);
            meta.dismissedSuggestions = [...new Set([...(meta.dismissedSuggestions || []), clean])];
        }, { toast, errorMessage: 'Could not dismiss suggestion' });
        if (out.status === 'saved' || out.status === 'conflicted') onRenderTools?.();
    }

    function createEntryForSuggestion(name) {
        const { session } = store.state;
        session.bookData ||= { entries: {} };
        session.bookData.entries ||= {};
        const uid = nextCardUid(session.bookData.entries);
        const triggers = defaultTriggers(name).split(',').map(s => s.trim()).filter(Boolean);
        return createDefaultCardEntry({
            uid,
            comment: name,
            key: triggers.length ? triggers : [name],
        });
    }

    /* -------------------------------------------------------------- */
    /* Memory & Continuity Background Worker                          */
    /* -------------------------------------------------------------- */
    function cleanEvidenceRange(messages, from, to) {
        const out = [];
        for (let i = Math.max(0, from); i <= Math.min(messages.length - 1, to); i++) {
            const m = messages[i];
            if (!m || m.is_system) continue;
            if (m.extra?.depart === 'direction' || classifyMessage(m) === 'direction') continue;
            const text = stripThinkingTags(m.mes).trim();
            if (!text) continue;
            out.push(`[Passage ${i + 1}] ${text}`);
        }
        return out.join('\n\n');
    }

    function pendingMemoryCount() {
        const meta = ensureMetaArrays();
        return pendingRanges(meta, store.getMessages().length, planMemoryChunks, MEMORY_CHUNK, MEMORY_LAG).length;
    }

    /** Highest contiguous non-dirty passage index summarized in memory blocks (for Steady Window). */
    function memorizedThrough() {
        return calcMemorizedThrough(ensureMetaArrays().memories);
    }

    /**
     * Shared digest condenser used by both background auto-memory (`runMemoryRanges`)
     * and interactive `updateStorySummary`, committing metadata through `transactMeta`.
     */
    async function condenseDigest({
        gen,
        background = true,
        forceAll = false,
        stillLive = () => true,
        interactive = false,
    }) {
        const meta = ensureMetaArrays();
        const plan = digestPlan(meta, { force: forceAll });
        if (!plan?.text?.trim()) {
            if (forceAll) throw new Error('No automatic memory blocks to summarize.');
            return { status: 'skipped' };
        }
        if (!stillLive()) return { status: 'stale' };

        const raw = await runFaithfulHelper({
            systemPrompt: 'You are a concise story editor. Condense these plot points into 3 to 6 factual, chronological sentences without losing names, injuries, promises, or unfinished business.',
            prompt: `Story events so far:\n${plan.text.slice(-8000)}\n\nWrite a concise chronological summary paragraph with no preamble.`,
            responseLength: 320,
            background,
        });
        if (!store.isCurrent(gen) || !stillLive()) return { status: 'stale' };
        const condensed = sanitizeRecapProse(raw);
        if (!condensed) {
            if (forceAll) throw new Error('Summary reply was empty.');
            return { status: 'skipped' };
        }
        return transactMeta(store, persistStory, (curMeta) => {
            if (!store.isCurrent(gen) || !stillLive()) return false;
            ensureMetaArrays(curMeta);
            startContinuity(curMeta);
            if (plan.clearBase) delete curMeta.summaryBase;
            curMeta.arcDigest = { to: plan.to, text: condensed };
            refreshRecap(curMeta);
        }, interactive ? { toast, errorMessage: 'Could not save story summary' } : {});
    }

    function upsertMemoryBlock(curMeta, from, to, fields = {}) {
        ensureMetaArrays(curMeta);
        startContinuity(curMeta);
        const existing = curMeta.memories.find(m => m.from === from && m.to === to);
        const item = {
            id: existing?.id || `m-${from}-${to}`,
            from,
            to,
            text: '',
            keys: [],
            arc: '',
            changes: [],
            ...fields,
        };
        if (existing) {
            Object.assign(existing, item);
            delete existing.dirty;
        } else {
            curMeta.memories.push(item);
            curMeta.memories.sort((a, b) => a.from - b.from);
        }
        return item;
    }

    /**
     * Shared continuity memory-block worker used by both silent background `runAutoMemory`
     * and interactive `catchUpMemories` (eliminating duplicate parsing/upsert/persist loops).
     */
    async function runMemoryRanges({
        maxBlocks = 2,
        background = true,
        interactive = false,
        isLive = () => true,
        runDigest = false,
    } = {}) {
        if (memoryBusy) {
            if (interactive) toast('Memory worker is already running.', 'info');
            return 0;
        }
        if (interactive && store.state.generating.active) {
            toast('Wait for the current turn to finish.', 'info');
            return 0;
        }
        if (!interactive && store.activeSettings().memoryEnabled === false) return 0;
        const { session } = store.state;
        if (!session.avatar || !session.file) return 0;
        const gen = session.generation;
        const meta = ensureMetaArrays();
        const messages = store.getMessages();
        const ranges = pendingRanges(meta, messages.length, planMemoryChunks, MEMORY_CHUNK, MEMORY_LAG).slice(0, maxBlocks);
        if (!ranges.length && (!runDigest || !digestPlan(meta))) {
            if (interactive) toast('Memories are already up to date.', 'info');
            return 0;
        }

        memoryBusy = true;
        let completed = 0;
        const player = meta.playerName || store.activeSettings().userName || '';
        const stillLive = () => store.isCurrent(gen) && (interactive ? !store.state.generating.active : isLive());
        if (interactive) reportEvent('memory', 'memory_catchup_start');

        try {
            for (let idx = 0; idx < ranges.length; idx++) {
                if (!stillLive()) return completed;
                const [from, to] = ranges[idx];
                if (interactive) {
                    memoryProgress = `Summarizing block ${idx + 1} of ${ranges.length} (passages ${from + 1}–${to + 1})…`;
                    onRenderTools?.();
                }

                const liveNow = store.getMessages();
                const evidence = cleanEvidenceRange(liveNow, from, to);
                if (!evidence) {
                    const out = await transactMeta(store, persistStory, (curMeta) => {
                        if (!stillLive()) return false;
                        upsertMemoryBlock(curMeta, from, to);
                    }, interactive ? { toast, errorMessage: 'Could not save memory' } : {});
                    if (out.status === 'conflicted' || out.status === 'stale') return completed;
                    if (out.status === 'error') return completed;
                    continue;
                }

                const instructions = memoryInstructions(ensureMetaArrays(), from, evidence, { json: true });
                const raw = await runFaithfulHelper({
                    systemPrompt: 'You are a meticulous story continuity archivist. Summarize only what actually happened in the passages.',
                    prompt: `${evidence}\n\n${instructions}`,
                    responseLength: MEMORY_REPLY_TOKENS,
                    background,
                    schema: 'continuity',
                });
                if (!stillLive()) return completed;
                const liveMessages = store.getMessages();
                if (to >= liveMessages.length || cleanEvidenceRange(liveMessages, from, to) !== evidence) continue;

                const parsed = readContinuity(raw, evidence, parseMemoryOutput, player);
                if (!parsed.text) continue;
                const out = await transactMeta(store, persistStory, (curMeta) => {
                    if (!stillLive()) return false;
                    const checkMessages = store.getMessages();
                    if (to >= checkMessages.length || cleanEvidenceRange(checkMessages, from, to) !== evidence) return false;
                    upsertMemoryBlock(curMeta, from, to, {
                        ...(parsed.title ? { title: parsed.title } : {}),
                        text: parsed.text || '',
                        keys: parsed.keys || [],
                        arc: parsed.arc || '',
                        changes: parsed.changes || [],
                    });
                    refreshRecap(curMeta, from);
                }, interactive ? { toast, errorMessage: 'Could not save memory' } : {});
                if (out.status === 'saved') {
                    completed++;
                } else if (out.status === 'conflicted' || out.status === 'stale' || out.status === 'error') {
                    return completed;
                }
            }

            if (runDigest && stillLive()) {
                await condenseDigest({ gen, background, forceAll: false, stillLive, interactive });
            }
            if (interactive) {
                reportEvent('memory', 'memory_catchup_done');
                toast(completed
                    ? `Updated ${completed} memory block${completed === 1 ? '' : 's'}`
                    : 'Memory reply was unreadable — try again.', completed ? 'ok' : 'info');
            }
            return completed;
        } catch (err) {
            if (interactive && err?.name !== 'AbortError' && store.isCurrent(gen)) {
                reportEvent('memory', 'memory_catchup_error');
                toast(`Memory update failed: ${err.message}`, 'error');
            }
            return completed;
        } finally {
            memoryBusy = false;
            memoryProgress = '';
            if (store.isCurrent(gen)) onRenderTools?.();
        }
    }

    function runAutoMemory({ maxBlocks = 2, isLive = () => true, background = false } = {}) {
        return runMemoryRanges({ maxBlocks, background, interactive: false, isLive, runDigest: true });
    }

    function catchUpMemories({ maxBlocks = 6 } = {}) {
        return runMemoryRanges({ maxBlocks, background: true, interactive: true, runDigest: false });
    }

    async function updateStorySummary() {
        if (memoryBusy) {
            toast('Memory worker is already running.', 'info');
            return;
        }
        if (store.state.generating.active) {
            toast('Wait for the current turn to finish.', 'info');
            return;
        }
        const { session } = store.state;
        const gen = session.generation;
        const meta = ensureMetaArrays();
        if (!meta.memories.length) {
            toast('Create memory blocks first before condensing the summary.', 'info');
            return;
        }
        memoryBusy = true;
        memoryProgress = 'Updating story summary…';
        onRenderTools?.();
        reportEvent('memory', 'summary_update_start');

        try {
            const out = await condenseDigest({
                gen,
                background: true,
                forceAll: true,
                stillLive: () => !store.state.generating.active,
                interactive: true,
            });
            if (out.status === 'saved') {
                reportEvent('memory', 'summary_update_done');
                toast('Story summary updated', 'ok');
            }
        } catch (err) {
            if (err?.name !== 'AbortError' && store.isCurrent(gen)) toast(`Summary update failed: ${err.message}`, 'error');
        } finally {
            memoryBusy = false;
            memoryProgress = '';
            if (store.isCurrent(gen)) onRenderTools?.();
        }
    }

    async function rebuildAllMemories() {
        if (memoryBusy) return;
        if (store.state.generating.active) {
            toast('Wait for the current turn to finish.', 'info');
            return;
        }
        if (!globalThis.confirm?.('Rebuild all automatic memories from the story passages? (Pinned manual facts stay intact.)')) return;
        const out = await transactMeta(store, persistStory, (meta) => {
            ensureMetaArrays(meta);
            meta.memories = [];
            delete meta.arcDigest;
            delete meta.summaryBase;
            refreshRecap(meta, 0);
        }, { toast, errorMessage: 'Could not clear memories for rebuild' });
        if (out.status !== 'saved') return;
        onRenderTools?.();
        await catchUpMemories({ maxBlocks: 10 });
    }

    async function editMemoryBlock(memoryId, nextText) {
        const out = await transactMeta(store, persistStory, (meta) => {
            ensureMetaArrays(meta);
            const mem = meta.memories.find(m => m.id === memoryId);
            if (!mem) return false;
            reviseMemory(meta, mem, nextText);
        }, { toast, errorMessage: 'Could not update memory' });
        if (out.status === 'saved') {
            toast('Memory updated', 'ok');
            onRenderTools?.();
        } else if (out.status === 'conflicted') {
            onRenderTools?.();
        }
    }

    function invalidateOnEdit(passageIndex, structural = false) {
        const meta = ensureMetaArrays();
        return invalidateRange(meta, passageIndex, store.getMessages().length, structural);
    }

    /* -------------------------------------------------------------- */
    /* Pure-Vanilla World State Fact Editor (zero jQuery)             */
    /* -------------------------------------------------------------- */
    function renderFactsEditor(host) {
        if (!host) return;
        const meta = ensureMetaArrays();
        const facts = currentFacts(meta).filter(f => f.value || f.manual);

        host.innerHTML = `
            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>World State Facts (${facts.filter(f => f.value).length})</strong>
                    <button id="btnToggleAddFact" type="button" class="dep-chip dep-chip-accent">+ Pin fact</button>
                </div>
                <div class="dep-muted">Tracks injuries, holders, locations, goals, promises, and private knowledge/beliefs.</div>

                <div id="addFactForm" class="dep-studio-form" hidden>
                    <input id="factSubject" class="dep-input" maxlength="72" placeholder="Subject (e.g. Clara or Brass key)" />
                    <select id="factField" class="dep-select">
                        ${FACT_FIELDS.map(f => `<option value="${f}">${f}</option>`).join('')}
                    </select>
                    <input id="factTopic" class="dep-input" maxlength="48" placeholder="Topic (required for knowledge / belief / unaware)" hidden />
                    <input id="factValue" class="dep-input" maxlength="220" placeholder="Current fact value" />
                    <div class="dep-row-end">
                        <button id="btnFactCancel" type="button" class="dep-btn dep-btn-sm">Cancel</button>
                        <button id="btnFactSave" type="button" class="dep-btn dep-btn-sm dep-btn-primary">Pin fact</button>
                    </div>
                </div>

                <div id="factList" class="dep-stack-sm">
                    ${facts.length ? facts.map((f, i) => `
                        <div class="dep-fact-row ${f.manual ? 'is-manual' : ''} ${!f.value ? 'is-hidden-fact' : ''}" data-fact-idx="${i}">
                            <div class="dep-fact-head">
                                <span>
                                    <strong>${escapeHtml(f.subject)}</strong>
                                    <span class="dep-fact-pill">${escapeHtml(f.field)}</span>
                                    ${f.topic ? `<span class="dep-fact-pill dep-fact-topic">${escapeHtml(f.topic)}</span>` : ''}
                                    ${f.manual ? '<span class="dep-fact-pill dep-fact-pin">pinned</span>' : ''}
                                </span>
                                <span class="dep-row">
                                    <button type="button" class="dep-chip" data-fact-edit="${i}">Edit</button>
                                    ${f.manual
                                        ? `<button type="button" class="dep-chip" data-fact-reset="${i}">Reset</button>`
                                        : `<button type="button" class="dep-chip dep-chip-danger" data-fact-hide="${i}">Hide</button>`}
                                </span>
                            </div>
                            <div class="dep-fact-val">${f.value ? escapeHtml(f.value) : '<em class="dep-muted">(Suppressed automatic fact)</em>'}</div>
                        </div>`).join('') : '<div class="dep-muted">No tracked facts yet. Pin a fact or catch up memories.</div>'}
                </div>
            </div>`;

        const formEl = host.querySelector('#addFactForm');
        const fieldSel = host.querySelector('#factField');
        const topicInp = host.querySelector('#factTopic');
        let editingFact = null;
        const factAt = (f, last) => (Number.isInteger(f?.at) ? Math.min(f.at, last) : last);
        const syncTopic = () => { topicInp.hidden = !privateView(fieldSel.value); };
        fieldSel.addEventListener('change', syncTopic);
        syncTopic();

        host.querySelector('#btnToggleAddFact').addEventListener('click', () => {
            editingFact = null;
            host.querySelector('#factSubject').value = '';
            host.querySelector('#factTopic').value = '';
            host.querySelector('#factValue').value = '';
            fieldSel.value = 'condition';
            syncTopic();
            formEl.hidden = !formEl.hidden;
        });
        host.querySelector('#btnFactCancel').addEventListener('click', () => {
            editingFact = null;
            formEl.hidden = true;
            onRenderTools?.();
        });
        host.querySelector('#btnFactSave').addEventListener('click', async () => {
            const subject = host.querySelector('#factSubject').value.trim();
            const field = fieldSel.value;
            const topic = privateView(field) ? topicInp.value.trim() : '';
            const value = host.querySelector('#factValue').value.trim();
            if (!subject || !value) { toast('Subject and value are required.', 'info'); return; }
            if (privateView(field) && !topic) {
                toast('Topic is required for knowledge, belief, and unaware facts.', 'info');
                topicInp.focus();
                return;
            }
            const prevFact = editingFact;
            const changedKey = prevFact && (
                prevFact.subject.toLowerCase() !== subject.toLowerCase()
                || prevFact.field !== field
                || String(prevFact.topic || '').toLowerCase() !== topic.toLowerCase()
            );
            let valid = true;
            const out = await transactMeta(store, persistStory, (curMeta) => {
                ensureMetaArrays(curMeta);
                const curLastIdx = Math.max(0, store.getMessages().length - 1);
                const at = factAt(prevFact, curLastIdx);
                if (changedKey) {
                    const hasAuto = currentFacts({ memories: curMeta.memories, factEdits: [] }).some(f => f.id === prevFact.id);
                    setFact(curMeta, prevFact.subject, prevFact.field, '', at, !hasAuto, prevFact.topic || '');
                }
                if (!setFact(curMeta, subject, field, value, at, false, topic)) {
                    valid = false;
                    return false;
                }
            }, { toast, errorMessage: 'Could not save fact' });
            if (!valid) {
                toast('Check subject, topic, and value length.', 'error');
                return;
            }
            if (out.status !== 'saved') return;
            editingFact = null;
            toast('Fact pinned', 'ok');
            formEl.hidden = true;
            renderFactsEditor(host);
            onRenderTools?.();
        });

        host.querySelectorAll('[data-fact-edit]').forEach(btn => {
            btn.addEventListener('click', () => {
                const f = facts[Number(btn.dataset.factEdit)];
                if (!f) return;
                editingFact = f;
                host.querySelector('#factSubject').value = f.subject;
                fieldSel.value = f.field;
                syncTopic();
                topicInp.value = f.topic || '';
                host.querySelector('#factValue').value = f.value || '';
                formEl.hidden = false;
                host.querySelector('#factValue').focus();
            });
        });

        const bindFactAction = (sel, dataKey, { reset, errorMessage, successMessage }) => {
            host.querySelectorAll(sel).forEach(btn => {
                btn.addEventListener('click', async () => {
                    const f = facts[Number(btn.dataset[dataKey])];
                    if (!f) return;
                    const out = await transactMeta(store, persistStory, (curMeta) => {
                        ensureMetaArrays(curMeta);
                        const curLastIdx = Math.max(0, store.getMessages().length - 1);
                        setFact(curMeta, f.subject, f.field, '', factAt(f, curLastIdx), reset, f.topic || '');
                    }, { toast, errorMessage });
                    if (out.status !== 'saved') return;
                    toast(successMessage, 'ok');
                    renderFactsEditor(host);
                });
            });
        };
        bindFactAction('[data-fact-reset]', 'factReset', { reset: true, errorMessage: 'Could not reset fact', successMessage: 'Manual override reset' });
        bindFactAction('[data-fact-hide]', 'factHide', { reset: false, errorMessage: 'Could not hide fact', successMessage: 'Fact hidden from AI' });
    }

    return {
        DEPTHS,
        cardTopics,
        get memoryBusy() { return memoryBusy; },
        get memoryProgress() { return memoryProgress; },
        draftCardWithAi,
        getSuggestedCards,
        dismissSuggestion,
        createEntryForSuggestion,
        pendingMemoryCount,
        canUpdateSummary: () => Boolean(digestPlan(store.getMeta(), { force: true })),
        memorizedThrough,
        runAutoMemory,
        catchUpMemories,
        updateStorySummary,
        rebuildAllMemories,
        editMemoryBlock,
        invalidateOnEdit,
        renderFactsEditor,
    };
}
