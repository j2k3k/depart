/**
 * Stories Library, New Story (7 scenarios), and Native Importer (.jsonl / .json / .png).
 *
 * Uses JSON-tuple story keys + explicit `data-avatar`/`data-file` attributes (zero `::` split bugs),
 * `forkOf.parentIntegrity` fork-tree grouping with `forkOf.chat` fallback,
 * auto-escaping `html` templates, and disables disk-mutating New/Import/Rename/Delete inside a Try.
 */
import { SCENARIOS } from '../../shared/lib/scenarios.js';
import { html, raw, setHtml } from './html.js';
import { renderWorldRuleSourceOptions, importWorldRuleChoice } from './world-rules-model.js';

export function storyKey(avatar, file) {
    return JSON.stringify([String(avatar || ''), String(file || '')]);
}

function bytesToBase64(bytes) {
    const CHUNK = 8192;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
}

function readStoryRef(el) {
    return {
        avatar: el?.dataset?.avatar || '',
        file: el?.dataset?.file || '',
    };
}

export function buildStoryTree(items) {
    const nodes = new Map();
    const byIntegrity = new Map();
    for (const s of items || []) {
        const key = storyKey(s.avatar, s.file);
        const node = { story: s, key, children: [] };
        nodes.set(key, node);
        const integ = String(s.integrity || '').trim();
        if (integ) byIntegrity.set(`${s.avatar}\0${integ}`, node);
    }

    const resolveParentKey = (story) => {
        const parentInteg = String(story?.forkOf?.parentIntegrity || '').trim();
        if (parentInteg) {
            const hit = byIntegrity.get(`${story.avatar}\0${parentInteg}`);
            if (hit) return hit.key;
        }
        const parentFile = String(story?.forkOf?.chat || '').replace(/\.jsonl$/, '');
        return parentFile ? storyKey(story.avatar, parentFile) : '';
    };

    const roots = [];
    for (const node of nodes.values()) {
        const parentKey = resolveParentKey(node.story);
        if (parentKey && parentKey !== node.key && nodes.has(parentKey)) {
            let cur = parentKey;
            let cycle = false;
            const seen = new Set([node.key]);
            while (cur && nodes.has(cur)) {
                if (seen.has(cur)) { cycle = true; break; }
                seen.add(cur);
                cur = resolveParentKey(nodes.get(cur).story);
            }
            if (!cycle) {
                nodes.get(parentKey).children.push(node);
                continue;
            }
        }
        roots.push(node);
    }

    const latestMtime = (node) => Math.max(node.story.mtime || 0, ...node.children.map(latestMtime));
    const sortRec = (list) => {
        list.sort((a, b) => latestMtime(b) - latestMtime(a));
        for (const n of list) if (n.children.length) sortRec(n.children);
    };
    sortRec(roots);
    return roots;
}

export function createLibrary({
    sheetEl,
    titleEl,
    bodyEl,
    store,
    api,
    toast,
    onOpenStory,
    onOpenTry,
    onDiscardTry,
    onCreateStory,
    onStoryRenamed,
    onDeleteStory,
    onOpenWorldPacks,
    onClose,
}) {
    let storiesCache = [];
    let storiesLoadedOnce = false;
    let loadingStories = false;
    let filterText = '';
    let searchHits = null;
    let searchTimer = null;
    let searchController = null;
    let listBound = false;
    const expandedTrees = new Set();
    const collapsedTrees = new Set();
    const displayCharacterName = (rawName) => {
        const clean = String(rawName || '').replace(/\.png$/i, '').trim();
        return clean === 'Depart Narrator' ? 'Narrator' : (clean || 'Narrator');
    };

    async function loadAllStories() {
        loadingStories = true;
        try {
            const data = await api.listStories();
            store.state.characters = Array.isArray(data?.characters) ? data.characters : [];
            store.state.tries = Array.isArray(data?.tries) ? data.tries : [];
            storiesCache = Array.isArray(data?.stories) ? data.stories : [];
            storiesLoadedOnce = true;
        } finally {
            loadingStories = false;
        }
    }

    function countDescendants(node) {
        let total = 0;
        for (const c of node.children) total += 1 + countDescendants(c);
        return total;
    }

    function containsOpenStory(node, cur) {
        if (!cur.tryId && cur.avatar === node.story.avatar && cur.file === node.story.file) return true;
        return node.children.some(c => containsOpenStory(c, cur));
    }

    function syncHeaderButtons() {
        const isTry = !!store.state.session.tryId;
        const view = store.state.ui.libraryOpen ? (store.state.ui.libraryView || 'list') : 'list';
        const newBtn = sheetEl?.querySelector?.('#btnLibNew');
        if (newBtn) {
            newBtn.hidden = view === 'new';
            newBtn.disabled = isTry;
            newBtn.title = isTry ? 'Keep or discard Try first' : '';
        }
        const impBtn = sheetEl?.querySelector?.('#btnLibImport');
        if (impBtn) impBtn.hidden = view === 'import';
    }

    function renderResultsInto(resultsEl) {
        const cur = store.state.session;
        const isTry = !!cur.tryId;
        const q = filterText.trim().toLowerCase();
        const filtered = storiesCache.filter(s => {
            if (!q) return true;
            if (s.title.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q) || s.characterName.toLowerCase().includes(q)) return true;
            if (searchHits?.has(storyKey(s.avatar, s.file))) return true;
            return false;
        });

        const tryDisplayName = (t) => {
            const parentEntry = t.parent ? storiesCache.find(s => s.avatar === t.avatar && s.file === t.parent) : null;
            if (parentEntry?.title) return `${parentEntry.title} — Try`;
            const rawFile = String(t.file || '').trim();
            if (/^Depart Try\s+[0-9a-f-]{8,}$/i.test(rawFile)) return t.parent ? `${t.parent} — Try` : 'Untitled Try';
            return rawFile || 'Untitled Try';
        };

        const tryFrag = store.state.tries.map(t => {
            const parentLabel = t.parent
                ? (storiesCache.find(s => s.avatar === t.avatar && s.file === t.parent)?.title || t.parent)
                : '';
            return html`<div class="dep-card dep-card-try">
                <div class="dep-card-row">
                    <div class="dep-row-wrap dep-items-center">
                        <strong class="dep-try-label">${tryDisplayName(t)}</strong>
                        <span class="dep-chip dep-chip-try dep-chip-xs">Try</span>
                    </div>
                    <div class="dep-banner-actions">
                        <button type="button" class="dep-chip dep-chip-accent" data-open-try="${t.id}">Open</button>
                        <button type="button" class="dep-chip dep-chip-danger" data-drop-try="${t.id}">Discard</button>
                    </div>
                </div>
                <div class="dep-muted">${displayCharacterName(t.character || t.avatar)}${parentLabel ? html` &middot; from ${parentLabel}` : ''}</div>
            </div>`;
        });

        const tryDisabledAttr = isTry ? raw(' disabled title="Keep or discard Try first"') : '';

        const renderStoryCard = (s, { isChild = false, forkCount = 0, expanded = false, treeKey = '' } = {}) => {
            const isOpen = !isTry && cur.avatar === s.avatar && cur.file === s.file;
            const snippet = searchHits?.get(storyKey(s.avatar, s.file)) || s.preview;
            const branchNote = isChild && Number.isInteger(s.forkOf?.at) ? html` &middot; from passage ${s.forkOf.at + 1}` : '';
            return html`<div class="dep-card dep-clickable ${isOpen ? 'dep-card-active' : ''} ${isChild ? 'dep-card-fork-child' : ''}" data-open-story="1" data-avatar="${s.avatar}" data-file="${s.file}">
                <div class="dep-card-row dep-lib-head">
                    <strong class="dep-lib-title">${s.title}</strong>
                    <div class="dep-banner-actions dep-lib-actions">
                        ${forkCount > 0 && html`<button type="button" class="dep-chip dep-chip-accent" data-toggle-tree="${treeKey}" aria-expanded="${expanded ? 'true' : 'false'}">${expanded ? '-' : '+'} ${forkCount} fork${forkCount === 1 ? '' : 's'}</button>`}
                        ${!isChild && s.forkOf && html`<span class="dep-chip dep-chip-xs">Fork</span>`}
                        <button type="button" class="dep-chip" data-rename="1" data-avatar="${s.avatar}" data-file="${s.file}"${tryDisabledAttr}>Rename</button>
                        <button type="button" class="dep-chip dep-chip-danger" data-del="1" data-avatar="${s.avatar}" data-file="${s.file}"${tryDisabledAttr}>Delete</button>
                    </div>
                </div>
                ${snippet && html`<div class="dep-muted dep-lib-snippet">${snippet}</div>`}
                <div class="dep-muted dep-text-xs">${s.count} passage${s.count === 1 ? '' : 's'} &middot; ${s.characterName}${branchNote}</div>
            </div>`;
        };

        const renderTreeNode = (node, depth = 0) => {
            const forkCount = countDescendants(node);
            const hasOpenChild = forkCount > 0 && node.children.some(c => containsOpenStory(c, cur));
            const expanded = forkCount > 0 && !collapsedTrees.has(node.key) && (expandedTrees.has(node.key) || hasOpenChild);
            const cardFrag = renderStoryCard(node.story, {
                isChild: depth > 0,
                forkCount: depth === 0 ? forkCount : 0,
                expanded,
                treeKey: node.key,
            });
            if (!node.children.length || (depth === 0 && !expanded)) return cardFrag;
            return html`${cardFrag}<div class="dep-fork-tree">${node.children.map(c => renderTreeNode(c, depth + 1))}</div>`;
        };

        let storiesFrag;
        if (!filtered.length) {
            storiesFrag = loadingStories && !storiesLoadedOnce && !q
                ? html`<div class="dep-muted dep-center-pad">Loading stories…</div>`
                : html`<div class="dep-muted dep-center-pad">No stories match yet. Tap <strong>New</strong> or <strong>Import</strong> above.</div>`;
        } else if (q) {
            storiesFrag = filtered.map(s => renderStoryCard(s));
        } else {
            storiesFrag = buildStoryTree(filtered).map(root => renderTreeNode(root, 0));
        }

        setHtml(resultsEl, html`${tryFrag}${storiesFrag}`);
    }

    function ensureListDelegation() {
        if (listBound) return;
        listBound = true;
        bodyEl.addEventListener('click', async (e) => {
            if (!bodyEl.querySelector('#libResults')) return;
            const openTryBtn = e.target.closest?.('[data-open-try]');
            if (openTryBtn) {
                const t = store.state.tries.find(x => x.id === openTryBtn.dataset.openTry);
                if (t) onOpenTry?.(t);
                return;
            }
            const dropTryBtn = e.target.closest?.('[data-drop-try]');
            if (dropTryBtn) {
                const t = store.state.tries.find(x => x.id === dropTryBtn.dataset.dropTry);
                if (!t) return;
                if (!globalThis.confirm?.('Discard this Try? Nothing from it will be saved.')) return;
                await onDiscardTry?.(t);
                await refresh();
                return;
            }
            const toggleTreeBtn = e.target.closest?.('[data-toggle-tree]');
            if (toggleTreeBtn) {
                e.stopPropagation();
                const key = toggleTreeBtn.dataset.toggleTree;
                const wasExpanded = toggleTreeBtn.getAttribute('aria-expanded') === 'true' || expandedTrees.has(key);
                if (wasExpanded) {
                    expandedTrees.delete(key);
                    collapsedTrees.add(key);
                } else {
                    collapsedTrees.delete(key);
                    expandedTrees.add(key);
                }
                const resultsEl = bodyEl.querySelector('#libResults');
                if (resultsEl) renderResultsInto(resultsEl);
                return;
            }
            const renameBtn = e.target.closest?.('[data-rename]');
            if (renameBtn) {
                e.stopPropagation();
                if (renameBtn.disabled || store.state.session.tryId) return;
                const { avatar, file } = readStoryRef(renameBtn);
                const entry = storiesCache.find(s => s.avatar === avatar && s.file === file);
                const currentLabel = entry?.title || file;
                const next = globalThis.prompt?.('Rename story:', currentLabel)?.trim();
                if (!next || next === currentLabel) return;
                try {
                    const renamed = await api.renameChat(avatar, file, next);
                    onStoryRenamed?.(avatar, file, renamed?.sanitizedFileName || next, next, renamed?.stamp || '', renamed?.updatedForks || null);
                    toast('Story renamed', 'ok');
                    await refresh();
                } catch (err) {
                    toast(err.message, 'error');
                }
                return;
            }
            const delBtn = e.target.closest?.('[data-del]');
            if (delBtn) {
                e.stopPropagation();
                if (delBtn.disabled || store.state.session.tryId) return;
                const { avatar, file } = readStoryRef(delBtn);
                const entry = storiesCache.find(s => s.avatar === avatar && s.file === file);
                if (!globalThis.confirm?.(`Delete "${entry?.title || file}" permanently?`)) return;
                const deleted = await onDeleteStory?.({ avatar, file, isFork: Boolean(entry?.forkOf) });
                if (deleted) await refresh();
                return;
            }
            const storyCard = e.target.closest?.('[data-open-story]');
            if (storyCard && !e.target.closest('button')) {
                const { avatar, file } = readStoryRef(storyCard);
                onOpenStory?.(avatar, file);
            }
        });
    }

    function renderListView() {
        titleEl.textContent = 'Stories';
        ensureListDelegation();
        let searchInput = bodyEl.querySelector('#libSearchInput');
        let resultsEl = bodyEl.querySelector('#libResults');
        // Keep #libSearchInput mounted outside #libResults so iPhone keyboard never drops while typing!
        if (!searchInput || !resultsEl) {
            setHtml(bodyEl, html`
                <input id="libSearchInput" class="dep-input" type="search" placeholder="Search titles or story text…" value="${filterText}" />
                <div id="libResults" class="dep-stack-sm"></div>`);
            searchInput = bodyEl.querySelector('#libSearchInput');
            resultsEl = bodyEl.querySelector('#libResults');
            searchInput.addEventListener('input', () => {
                filterText = searchInput.value;
                clearTimeout(searchTimer);
                searchController?.abort();
                searchController = null;
                const term = filterText.trim();
                searchHits = null;
                renderResultsInto(resultsEl);
                if (!term) return;
                searchTimer = setTimeout(async () => {
                    const ctl = new AbortController();
                    searchController = ctl;
                    const hits = new Map();
                    const res = await api.searchStories(term, ctl.signal).catch(() => []);
                    if (ctl.signal.aborted) return;
                    for (const h of res || []) {
                        hits.set(storyKey(h.avatar, String(h.file || h.file_name || '').replace(/\.jsonl$/, '')), h.snippet);
                    }
                    searchHits = hits;
                    if (store.state.ui.libraryOpen && store.state.ui.libraryView === 'list') {
                        const target = bodyEl.querySelector('#libResults');
                        if (target) renderResultsInto(target);
                    }
                }, 260);
            });
        } else if (searchInput.value !== filterText && document.activeElement !== searchInput) {
            searchInput.value = filterText;
        }
        renderResultsInto(resultsEl);
    }

    function renderNewView() {
        titleEl.textContent = 'New Story';
        const isTry = !!store.state.session.tryId;
        const defaultName = store.activeSettings().userName || 'Traveler';
        let selectedIdx = 0;
        let selectedRuleChoice = '';
        let ruleSources = { packs: [], stories: [] };

        const allScenarios = () => {
            const packScenarios = [];
            for (const p of ruleSources.packs || []) {
                for (const sc of p.scenarios || []) {
                    packScenarios.push({ ...sc, _ruleChoice: `pack::${p.id}`, _packName: p.name });
                }
            }
            return [...SCENARIOS, ...packScenarios];
        };

        const renderRuleOptions = () => renderWorldRuleSourceOptions({
            packs: ruleSources.packs,
            stories: ruleSources.stories,
            selected: selectedRuleChoice,
            emptyLabel: 'None (generic story)',
            packDetail: 'cards',
        });

        let userPickedRules = false;
        let titleDirty = false;
        let essentialsDirty = false;
        let openingDirty = false;

        const selectScenario = (idx) => {
            selectedIdx = idx;
            const picked = selectedIdx >= 0 ? allScenarios()[selectedIdx] : null;
            if (picked?._ruleChoice) {
                selectedRuleChoice = picked._ruleChoice;
                userPickedRules = false;
            } else if (!userPickedRules) {
                selectedRuleChoice = '';
            }
            draw();
        };

        const bindScenarioChips = (container) => {
            container?.querySelectorAll('[data-sc]').forEach(btn => {
                btn.addEventListener('click', () => selectScenario(Number(btn.dataset.sc)));
            });
        };

        const scenarioChipsHtml = (list) => html`
            ${list.map((s, i) => html`<button type="button" class="dep-chip ${i === selectedIdx ? 'is-active' : ''}" data-sc="${i}">${s._packName ? `${s.title} (${s._packName})` : s.title}</button>`)}
            <button type="button" class="dep-chip ${selectedIdx === -1 ? 'is-active' : ''}" data-sc="-1">Write your own</button>`;

        const draw = () => {
            const list = allScenarios();
            const sc = selectedIdx >= 0 ? list[selectedIdx] : null;
            const fill = t => String(t || '').replace(/\{name\}/gi, playerNameInputValue());
            const disabledAttr = isTry ? raw(' disabled') : '';
            setHtml(bodyEl, html`
                ${isTry && html`<div class="dep-card dep-card-try"><div class="dep-muted">Creating a new story is disabled while an ephemeral Try is open. Keep or discard your Try first.</div></div>`}
                <div class="dep-field">
                    <label for="newPlayerName">Your character name</label>
                    <input id="newPlayerName" class="dep-input" placeholder="${defaultName}" value="${playerNameVal}"${disabledAttr} />
                </div>
                <div class="dep-field">
                    <label>Choose a starting scenario</label>
                    <div id="newScenarioChips" class="dep-row-wrap">${scenarioChipsHtml(list)}</div>
                </div>
                <div class="dep-field">
                    <label for="newTitle">Story title</label>
                    <input id="newTitle" class="dep-input" value="${sc ? sc.title : 'Untitled Story'}"${disabledAttr} />
                </div>
                <div class="dep-field">
                    <label for="newEssentials">Plot Essentials (always in context)</label>
                    <textarea id="newEssentials" class="dep-input" rows="3"${disabledAttr}>${sc ? fill(sc.essentials) : ''}</textarea>
                </div>
                <div class="dep-field">
                    <label for="newOpening">Opening passage (leave blank to let the narrator open)</label>
                    <textarea id="newOpening" class="dep-input" rows="4"${disabledAttr}>${sc ? fill(sc.opening) : ''}</textarea>
                </div>
                <div class="dep-field">
                    <div class="dep-card-row">
                        <label for="newWorldRules">World Rules (voice &amp; painter rules — optional)</label>
                        ${typeof onOpenWorldPacks === 'function' && html`<button type="button" class="dep-chip" id="btnNewManagePacks">Manage packs</button>`}
                    </div>
                    <select id="newWorldRules" class="dep-select"${disabledAttr}>${raw(renderRuleOptions())}</select>
                </div>
                <div class="dep-row-end">
                    <button type="button" class="dep-btn" id="btnBackToList">Back</button>
                    <button type="button" class="dep-btn dep-btn-primary" id="btnStartNew"${isTry ? raw(' disabled title="Keep or discard Try first"') : ''}>Start story</button>
                </div>`);

            titleDirty = false;
            essentialsDirty = false;
            openingDirty = false;
            const titleElInput = bodyEl.querySelector('#newTitle');
            const essEl = bodyEl.querySelector('#newEssentials');
            const openEl = bodyEl.querySelector('#newOpening');
            titleElInput?.addEventListener('input', () => { titleDirty = true; });
            essEl?.addEventListener('input', () => { essentialsDirty = true; });
            openEl?.addEventListener('input', () => { openingDirty = true; });
            bodyEl.querySelector('#newPlayerName').addEventListener('input', (e) => {
                playerNameVal = e.target.value;
                if (sc) {
                    if (!essentialsDirty && essEl) essEl.value = fill(sc.essentials);
                    if (!openingDirty && openEl) openEl.value = fill(sc.opening);
                }
            });
            bodyEl.querySelector('#newWorldRules').addEventListener('change', (e) => {
                selectedRuleChoice = e.target.value;
                userPickedRules = true;
                if (!titleDirty && !essentialsDirty && !openingDirty) {
                    const listNow = allScenarios();
                    const firstPackScIdx = listNow.findIndex(item => item._ruleChoice === selectedRuleChoice);
                    if (firstPackScIdx >= 0 && selectedIdx !== firstPackScIdx) {
                        selectedIdx = firstPackScIdx;
                        draw();
                    }
                }
            });
            bodyEl.querySelector('#btnNewManagePacks')?.addEventListener('click', () => {
                onOpenWorldPacks?.(refreshRuleSources);
            });
            bindScenarioChips(bodyEl);
            bodyEl.querySelector('#btnBackToList').addEventListener('click', () => {
                store.state.ui.libraryView = 'list';
                render();
            });
            const btnStartNew = bodyEl.querySelector('#btnStartNew');
            btnStartNew.addEventListener('click', async () => {
                if (btnStartNew.disabled || store.state.session.tryId) return;
                btnStartNew.disabled = true;
                try {
                    const title = bodyEl.querySelector('#newTitle').value.trim() || 'New Story';
                    const playerName = bodyEl.querySelector('#newPlayerName').value.trim() || defaultName;
                    const essentials = bodyEl.querySelector('#newEssentials').value.trim();
                    const opening = bodyEl.querySelector('#newOpening').value.trim();
                    const worldRules = selectedRuleChoice ? await importWorldRuleChoice(api, selectedRuleChoice) : null;
                    await onCreateStory?.({ title, playerName, essentials, opening, worldRules });
                } catch (err) {
                    toast(err?.message || 'Could not start story', 'error');
                } finally {
                    if (btnStartNew.isConnected && !store.state.session.tryId) btnStartNew.disabled = false;
                }
            });
        };

        const refreshRuleSources = () => {
            api.listWorldRuleSources?.().then((data) => {
                if (!data || !store.state.ui.libraryOpen || store.state.ui.libraryView !== 'new') return;
                const prevSc = selectedIdx >= 0 ? allScenarios()[selectedIdx] : null;
                ruleSources = data;
                if (selectedRuleChoice.startsWith('pack::') && !(data.packs || []).some(p => `pack::${p.id}` === selectedRuleChoice)) {
                    selectedRuleChoice = ''; userPickedRules = false;
                }
                const list = allScenarios();
                if (prevSc?._ruleChoice) selectedIdx = list.findIndex(s => s._ruleChoice === prevSc._ruleChoice && s.id === prevSc.id);
                else if (selectedIdx >= list.length) selectedIdx = 0;
                const sel = bodyEl.querySelector('#newWorldRules');
                if (sel) sel.innerHTML = renderRuleOptions();
                const chips = bodyEl.querySelector('#newScenarioChips');
                if (chips) {
                    setHtml(chips, scenarioChipsHtml(list));
                    bindScenarioChips(chips);
                }
            }).catch(() => {});
        };

        const savedUserName = String(store.activeSettings().userName || '').trim();
        let playerNameVal = (savedUserName && savedUserName !== 'Traveler') ? savedUserName : '';
        const playerNameInputValue = () => playerNameVal.trim() || defaultName;
        draw();
        refreshRuleSources();
    }

    let extPending = null; // { payload, preview, uiMod }
    let importersAddon = null; // { installed, version, formats, canManage }
    let importersAddonLoading = false;
    let importersAddonBusy = false;

    async function refreshImportersAddonStatus() {
        if (importersAddonLoading || typeof api.getImportersAddonStatus !== 'function') return;
        importersAddonLoading = true;
        try {
            importersAddon = await api.getImportersAddonStatus();
        } catch {
            importersAddon = { installed: false, version: '', formats: [], canManage: false };
        } finally {
            importersAddonLoading = false;
            if (store.state.ui.libraryOpen && store.state.ui.libraryView === 'import' && !extPending) {
                mountedView = '';
                render();
            }
        }
    }

    async function readExternalUploadPayload(file) {
        const name = String(file?.name || 'upload.json');
        let isBinary = /\.(?:zip|kaistory|png)$/i.test(name);
        if (!isBinary && typeof file?.slice === 'function') {
            try {
                const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
                const isZipSig = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b
                    && ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));
                const isPngSig = head.length >= 8 && head[0] === 137 && head[1] === 80 && head[2] === 78 && head[3] === 71
                    && head[4] === 13 && head[5] === 10 && head[6] === 26 && head[7] === 10;
                isBinary = isZipSig || isPngSig;
            } catch { /* fallback to text */ }
        }
        if (isBinary) {
            const buf = new Uint8Array(await file.arrayBuffer());
            return { fileName: name, contentBase64: bytesToBase64(buf) };
        }
        return { fileName: name, text: await file.text() };
    }

    function renderImportView() {
        if (extPending?.preview && typeof extPending.uiMod?.renderExternalPreviewView === 'function') {
            extPending.uiMod.renderExternalPreviewView({
                bodyEl,
                titleEl,
                preview: extPending.preview,
                characters: store.state.characters,
                defaultPlayerName: store.activeSettings().userName || 'Traveler',
                isTry: !!store.state.session.tryId,
                toast,
                html,
                raw,
                setHtml,
                onBack: () => {
                    extPending = null;
                    mountedView = '';
                    render();
                },
                onCommit: async ({ avatar_url, selections }) => {
                    if (store.state.session.tryId || !extPending?.payload) return;
                    const res = await api.commitExternalImport({
                        ...extPending.payload,
                        avatar_url,
                        selections,
                    });
                    extPending = null;
                    for (const b of res?.books || []) {
                        if (b?.name && !store.state.availableBooks.includes(b.name)) {
                            store.state.availableBooks = [...store.state.availableBooks, b.name].sort();
                        }
                    }
                    const sCount = (res?.stories || []).length;
                    const bCount = (res?.books || []).length;
                    if (sCount === 1 && bCount === 0) {
                        const st = res.stories[0];
                        toast(`Imported "${st.title}" (${st.passages} passages${st.cards > 0 ? `, ${st.cards} cards` : ''})`, 'ok');
                    } else if (bCount === 1 && sCount === 0) {
                        const bk = res.books[0];
                        toast(`Imported "${bk.name}" (${bk.entries} cards)`, 'ok');
                    } else {
                        const parts = [
                            sCount ? `${sCount} stor${sCount === 1 ? 'y' : 'ies'}` : '',
                            bCount ? `${bCount} card book${bCount === 1 ? '' : 's'}` : '',
                        ].filter(Boolean).join(' and ');
                        toast(`Imported ${parts || 'content'}`, 'ok');
                    }
                    store.state.ui.libraryView = 'list';
                    mountedView = '';
                    await refresh();
                },
            });
            return;
        }

        if (!importersAddon && !importersAddonLoading) {
            void refreshImportersAddonStatus();
        }

        titleEl.textContent = 'Import into Depart';
        const isTry = !!store.state.session.tryId;
        const disabledAttr = isTry ? raw(' disabled') : '';
        const addonDisabledAttr = (isTry || importersAddonBusy) ? raw(' disabled') : '';
        const addonInstalled = Boolean(importersAddon?.installed);
        const addonCanManage = Boolean(importersAddon?.canManage);
        const addonVer = String(importersAddon?.version || '').trim();
        const charOptions = store.state.characters.length
            ? store.state.characters.map(c => html`<option value="${c.avatar}">${displayCharacterName(c.name || c.avatar)}</option>`)
            : html`<option value="Depart Narrator.png">Narrator</option>`;

        setHtml(bodyEl, html`
            ${isTry && html`<div class="dep-card dep-card-try"><div class="dep-muted">Imports are disabled while an ephemeral Try is open. Keep or discard your Try first.</div></div>`}
            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>Import from AI Dungeon, NovelAI, or KoboldAI${addonInstalled ? '' : ' (Optional Add-on)'}</strong>
                    ${addonInstalled && addonVer && html`<span class="dep-muted dep-text-xs">v${addonVer}</span>`}
                </div>
                ${addonInstalled
                    ? html`
                        <div class="dep-muted">Imports AI Dungeon (.json, .zip, .md, .txt), NovelAI (.story, .scenario, .lorebook, naidata .png), and KoboldAI / KoboldAI Lite (.json, .kaistory, world_info) with a preview step before saving.</div>
                        <input id="impExtFile" type="file" class="dep-input"${disabledAttr} />
                        <div class="dep-row-wrap">
                            <button id="btnDoImpExt" type="button" class="dep-btn dep-btn-primary dep-btn-sm"${addonDisabledAttr}>Inspect &amp; Import</button>
                            ${addonCanManage && html`
                                <button id="btnUpdateImpAddon" type="button" class="dep-chip"${addonDisabledAttr}>${importersAddonBusy ? 'Updating...' : 'Update add-on'}</button>
                                <button id="btnRemoveImpAddon" type="button" class="dep-chip"${addonDisabledAttr}>Remove add-on</button>`}
                        </div>`
                    : html`
                        <div class="dep-muted">
                            ${importersAddonLoading && !importersAddon
                                ? 'Checking installed add-ons...'
                                : 'Not installed. Keeps Depart lightweight unless you are migrating stories, scenarios, or lorebooks from another platform. Downloads the official SHA-256-verified add-on (~30 KB) from GitHub with no restart required.'}
                        </div>
                        ${importersAddon && addonCanManage && html`
                            <button id="btnInstallImpAddon" type="button" class="dep-btn dep-btn-primary dep-btn-sm"${addonDisabledAttr}>${importersAddonBusy ? 'Downloading...' : 'Download Importers Add-on'}</button>`}
                        ${importersAddon && !addonCanManage && html`
                            <div class="dep-muted dep-text-xs">Ask your host admin to download the optional Importers add-on.</div>`}`}
            </div>
            <div class="dep-card">
                <strong>Import Story (.jsonl)</strong>
                <div class="dep-muted">Imports an existing Depart or SillyTavern JSONL story directly to disk.</div>
                <select id="impStoryChar" class="dep-select"${disabledAttr}>${charOptions}</select>
                <input id="impStoryFile" type="file" accept=".jsonl,application/json,text/plain" class="dep-input"${disabledAttr} />
                <button id="btnDoImpStory" type="button" class="dep-btn dep-btn-primary dep-btn-sm"${disabledAttr}>Import story</button>
            </div>
            <div class="dep-card">
                <strong>Import Story Cards (.json${addonInstalled ? ', .lorebook, world_info' : ''})</strong>
                <div class="dep-muted">${addonInstalled ? 'Imports Depart, SillyTavern, AI Dungeon, NovelAI .lorebook, or KoboldAI World Info into your worlds folder.' : 'Imports a Depart or SillyTavern World Info Story Cards JSON file into your worlds folder.'}</div>
                <input id="impBookFile" type="file" class="dep-input"${disabledAttr} />
                <button id="btnDoImpBook" type="button" class="dep-btn dep-btn-primary dep-btn-sm"${disabledAttr}>Import Story Cards</button>
            </div>
            <div class="dep-card">
                <strong>Import Character Card (.png)</strong>
                <div class="dep-muted">Imports a V2/V3 PNG character card.</div>
                <input id="impCharFile" type="file" accept="image/png,.png" class="dep-input"${disabledAttr} />
                <button id="btnDoImpChar" type="button" class="dep-btn dep-btn-primary dep-btn-sm"${disabledAttr}>Import character</button>
            </div>
            <div class="dep-row-end">
                <button type="button" class="dep-btn" id="btnImpBack">Back</button>
            </div>`);

        bodyEl.querySelector('#btnImpBack').addEventListener('click', () => {
            store.state.ui.libraryView = 'list';
            render();
        });

        let importBusy = false;
        const btnImpExt = bodyEl.querySelector('#btnDoImpExt');
        const btnInstallAddon = bodyEl.querySelector('#btnInstallImpAddon');
        const btnUpdateAddon = bodyEl.querySelector('#btnUpdateImpAddon');
        const btnRemoveAddon = bodyEl.querySelector('#btnRemoveImpAddon');
        const btnImpStory = bodyEl.querySelector('#btnDoImpStory');
        const btnImpBook = bodyEl.querySelector('#btnDoImpBook');
        const btnImpChar = bodyEl.querySelector('#btnDoImpChar');
        const importBtns = [btnImpExt, btnInstallAddon, btnUpdateAddon, btnRemoveAddon, btnImpStory, btnImpBook, btnImpChar].filter(Boolean);

        const runImport = async (fn) => {
            if (importBusy || store.state.session.tryId) return;
            importBusy = true;
            for (const b of importBtns) b.disabled = true;
            try {
                await fn();
            } finally {
                importBusy = false;
                const locked = !!store.state.session.tryId;
                for (const b of importBtns) {
                    if (b.isConnected !== false) b.disabled = locked;
                }
            }
        };

        const runInstallAddon = () => {
            if (importersAddonBusy || store.state.session.tryId) return;
            importersAddonBusy = true;
            mountedView = '';
            render();
            void api.installImportersAddon()
                .then((status) => {
                    importersAddon = status;
                    toast(`Importers add-on ready${status?.version ? ` (v${status.version})` : ''}`, 'ok');
                })
                .catch((err) => {
                    toast(err?.message || 'Could not download Importers add-on', 'error');
                })
                .finally(() => {
                    importersAddonBusy = false;
                    mountedView = '';
                    if (store.state.ui.libraryOpen && store.state.ui.libraryView === 'import') render();
                });
        };

        btnInstallAddon?.addEventListener('click', runInstallAddon);
        btnUpdateAddon?.addEventListener('click', runInstallAddon);
        btnRemoveAddon?.addEventListener('click', () => {
            if (importersAddonBusy || store.state.session.tryId) return;
            importersAddonBusy = true;
            mountedView = '';
            render();
            void api.removeImportersAddon()
                .then((status) => {
                    importersAddon = status;
                    extPending = null;
                    toast('Removed optional Importers add-on', 'ok');
                })
                .catch((err) => {
                    toast(err?.message || 'Could not remove Importers add-on', 'error');
                })
                .finally(() => {
                    importersAddonBusy = false;
                    mountedView = '';
                    if (store.state.ui.libraryOpen && store.state.ui.libraryView === 'import') render();
                });
        });

        btnImpExt?.addEventListener('click', () => {
            if (importBusy || store.state.session.tryId) return;
            const file = bodyEl.querySelector('#impExtFile').files?.[0];
            if (!file) return toast('Choose an AI Dungeon, NovelAI, or KoboldAI file first', 'error');
            void runImport(async () => {
                try {
                    const payload = await readExternalUploadPayload(file);
                    const uiUrl = `/api/addons/importers/ui.js?v=${encodeURIComponent(importersAddon?.version || String(Date.now()))}`;
                    const [preview, uiMod] = await Promise.all([
                        api.previewExternalImport(payload),
                        import(uiUrl),
                    ]);
                    extPending = { payload, preview, uiMod };
                    mountedView = '';
                    render();
                } catch (err) {
                    toast(err?.message || 'Could not inspect import file', 'error');
                }
            });
        });

        const bindFileImport = (btn, fileSel, missingMsg, onFile) => {
            btn.addEventListener('click', () => {
                if (importBusy || store.state.session.tryId) return;
                const file = bodyEl.querySelector(fileSel).files?.[0];
                if (!file) return toast(missingMsg, 'error');
                void runImport(async () => {
                    try {
                        await onFile(file);
                        store.state.ui.libraryView = 'list';
                        await refresh();
                    } catch (err) { toast(err.message, 'error'); }
                });
            });
        };

        bindFileImport(btnImpStory, '#impStoryFile', 'Choose a .jsonl file first', async (file) => {
            const content = await file.text();
            const avatar = bodyEl.querySelector('#impStoryChar').value;
            const res = await api.importStory({ avatar_url: avatar, file_name: file.name.replace(/\.jsonl$/i, ''), content });
            toast(`Imported ${res.file_name} (${res.count} passages)`, 'ok');
        });

        bindFileImport(btnImpBook, '#impBookFile', 'Choose a Story Cards or lorebook file first', async (file) => {
            const rawText = await file.text();
            const res = await api.importBook({ name: file.name.replace(/\.(?:json|lorebook)$/i, ''), data: rawText });
            if (res?.name && !store.state.availableBooks.includes(res.name)) {
                store.state.availableBooks = [...store.state.availableBooks, res.name].sort();
            }
            toast(`Imported "${res.name}" (${res.entries} cards)`, 'ok');
        });

        bindFileImport(btnImpChar, '#impCharFile', 'Choose a .png character card first', async (file) => {
            const buf = new Uint8Array(await file.arrayBuffer());
            const res = await api.importCharacter({ file_name: file.name.replace(/\.png$/i, ''), pngBase64: bytesToBase64(buf) });
            toast(`Imported character "${res.name}"`, 'ok');
        });
    }

    let mountedView = '';

    function render() {
        syncHeaderButtons();
        sheetEl.hidden = !store.state.ui.libraryOpen;
        if (sheetEl.hidden) {
            mountedView = '';
            return;
        }
        const view = store.state.ui.libraryView || 'list';
        if (view === 'new') {
            if (mountedView === 'new' && bodyEl.querySelector('#btnStartNew')) return;
            mountedView = 'new';
            renderNewView();
        } else if (view === 'import') {
            if (!extPending && mountedView === 'import' && bodyEl.querySelector('#impStoryFile')) return;
            if (extPending && mountedView === 'import-ext' && bodyEl.querySelector('#btnExtCommit')) return;
            mountedView = extPending ? 'import-ext' : 'import';
            renderImportView();
        } else {
            mountedView = 'list';
            renderListView();
        }
    }

    async function refresh() {
        await loadAllStories();
        render();
    }

    async function open(view = 'list') {
        mountedView = '';
        store.state.ui.libraryOpen = true;
        store.state.ui.libraryView = view;
        store.state.ui.toolsOpen = false;
        store.state.ui.sceneOpen = false;
        onClose?.();
        if (!storiesLoadedOnce && !storiesCache.length) loadingStories = true;
        render();
        try {
            await loadAllStories();
        } catch {
            loadingStories = false;
        }
        if (!store.state.ui.libraryOpen) return;
        const activeView = store.state.ui.libraryView || 'list';
        if (activeView === 'list') {
            render();
        } else if (activeView === 'import') {
            const sel = bodyEl.querySelector('#impStoryChar');
            if (sel && store.state.characters.length) {
                const prev = sel.value;
                setHtml(sel, store.state.characters.map(c => html`<option value="${c.avatar}">${displayCharacterName(c.name || c.avatar)}</option>`));
                if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
            }
        }
    }

    function clearSession() {
        extPending = null;
        importersAddon = null;
        importersAddonBusy = false;
        storiesCache = [];
        storiesLoadedOnce = false;
        loadingStories = false;
        mountedView = '';
        filterText = '';
        searchHits = null;
        clearTimeout(searchTimer);
        searchTimer = null;
        searchController?.abort();
        searchController = null;
        expandedTrees.clear();
        collapsedTrees.clear();
        store.state.ui.libraryOpen = false;
        store.state.ui.libraryView = 'list';
        if (sheetEl) sheetEl.hidden = true;
        if (bodyEl) {
            bodyEl.querySelectorAll?.('img').forEach(img => img.removeAttribute('src'));
            bodyEl.innerHTML = '';
        }
    }

    function close() {
        extPending = null;
        filterText = '';
        searchHits = null;
        clearTimeout(searchTimer);
        searchController?.abort();
        searchController = null;
        const inp = bodyEl.querySelector('#libSearchInput');
        if (inp) inp.value = '';
        store.state.ui.libraryOpen = false;
        render();
        onClose?.();
    }

    return { open, close, clearSession, refresh, render };
}
