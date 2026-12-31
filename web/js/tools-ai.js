/**
 * Story Tools — Tab 4: AI (Story Model, Remote API Routing, Read Aloud, Scene Painting, Reading & Rules).
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { DEFAULT_RULES, LENGTH_HINTS, SAMPLER_PRESETS, QWEN4_PROFILES } from '../../shared/prompt-presets.mjs';
import { getRemoteProvider, filterRemoteModels } from '../../shared/lib/remote-providers.js';
import { PAINT_STYLES } from './painter.js';
import { renderDisplaySection } from './tools-display.js';
import { bindSettingControls } from './tools.js';

const MODEL_PICKER_CAP = 40;
const remoteMru = []; // RAM-only tab-session MRU (zero localStorage writes)

function recordRemoteMru(id) {
    const clean = String(id || '').trim();
    if (!clean) return;
    const idx = remoteMru.indexOf(clean);
    if (idx >= 0) remoteMru.splice(idx, 1);
    remoteMru.unshift(clean);
    if (remoteMru.length > 4) remoteMru.length = 4;
}

export { filterRemoteModels };

function formatCtxPill(ctx) {
    const n = Number(ctx) || 0;
    if (n <= 0) return '';
    return `${Math.round(n / 1024)}k`;
}

export function renderAiTab(ctx) {
    const {
        bodyEl, store, api, toast, openModal, voices, painter,
        onSaveSettings, onRefreshModels, onSwitchModel, onOpenSetup, onOpenUpdate, state,
    } = ctx;
    const s = store.activeSettings();
    const { models } = store.state;
    const routing = models.routing || null;
    const apiEnabled = Boolean(routing?.apiEnabled);
    const localAvailable = routing ? Boolean(routing.localAvailable) : (models.backend !== 'none');
    const isHybrid = apiEnabled && localAvailable;
    const isApiOnly = apiEnabled && !localAvailable;
    const storyIsApi = apiEnabled && routing.storyRoute === 'api';
    const helperIsApi = apiEnabled && routing.helperRoute === 'api';
    const inTry = Boolean(store.state.session?.tryId);
    const imgModels = painter?.imageModels || { standard: [], nsfw: [] };
    const rerender = () => renderAiTab(ctx);
    const rulesVal = state.aiRulesDraft !== null ? state.aiRulesDraft : (s.rules || DEFAULT_RULES);

    const isAdmin = store.state.account?.isAdmin !== false;
    const canSwitch = isAdmin && models.canSwitch !== false;
    const activeModelName = models.list?.find(m => m.active)?.name || models.loadedName || models.current || '';
    const isQwen4 = !storyIsApi && !models.switching && (models.capabilities?.promptFormat
        ? models.capabilities.promptFormat === 'qwen4'
        : /^qwen4(?:[-_.]|$)/i.test(String(activeModelName || '').replace(/^koboldcpp\//i, '').trim()));

    const providerMeta = routing ? getRemoteProvider(routing.provider) : null;
    const providerLabel = routing?.providerLabel || providerMeta?.label || 'Remote API';
    const remoteCtxK = Math.round((routing?.effectiveContext || routing?.maxContext || store.state.nCtx || 32768) / 1024);

    async function applyRoutingPatch(patch, successMsg = 'AI routing updated') {
        if (inTry) {
            toast('Exit Try to change AI routing or models.', 'info');
            return false;
        }
        try {
            const res = await api.updateRouting(patch);
            if (res?.routing) {
                store.state.models = { ...store.state.models, routing: res.routing };
                if (res.routing.storyRoute === 'api' && res.routing.effectiveContext) {
                    store.state.nCtx = res.routing.effectiveContext;
                }
            }
            if (patch.model) recordRemoteMru(patch.model);
            if (patch.helperModel) recordRemoteMru(patch.helperModel);
            await onRefreshModels?.();
            toast(store.state.generating?.active ? `${successMsg} — applies to next turn` : successMsg, 'ok');
            if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') rerender();
            return true;
        } catch (err) {
            toast(err?.message || 'Could not update AI routing', 'error');
            if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') rerender();
            return false;
        }
    }

    function openRemoteModelPicker(target = 'story') {
        if (!openModal || inTry) return;
        const isHelper = target === 'helper';
        const currentVal = isHelper ? (routing?.helperModel || '') : (routing?.model || '');
        const starters = (providerMeta?.starterModels || []).map(id => ({ id, name: id, contextLength: 0 }));
        const catalogKey = `${routing?.provider || ''}|${routing?.protocol || ''}|${routing?.providerLabel || ''}`;
        if (state.remoteModelsCatalogKey !== catalogKey) {
            state.remoteModelsCatalogKey = catalogKey;
            state.remoteModelsCatalog = null;
        }
        let catalog = Array.isArray(state.remoteModelsCatalog) ? state.remoteModelsCatalog : [];
        let loading = catalog.length === 0;
        let loadErr = '';
        let query = '';
        let modalBody = null;
        let closeFn = null;

        const renderPickerList = () => {
            if (!modalBody) return;
            const listEl = modalBody.querySelector('#remotePickerList');
            const metaEl = modalBody.querySelector('#remotePickerMeta');
            if (!listEl || !metaEl) return;

            const typed = query.trim();
            const rows = [];
            if (isHelper) {
                const defaultLabel = storyIsApi
                    ? `Same as story model (${routing?.model || 'default'})`
                    : `Default remote model (${routing?.model || 'unset'})`;
                rows.push(`
                    <button type="button" class="dep-model-picker-row ${!currentVal ? 'is-active' : ''}" data-pick-remote="">
                        <span class="dep-model-picker-id">${escapeHtml(defaultLabel)}</span>
                        <span class="dep-model-picker-ctx">Default</span>
                    </button>`);
            }
            const exactInCatalog = typed && catalog.some(m => m.id.toLowerCase() === typed.toLowerCase());
            if (typed && !exactInCatalog) {
                rows.push(`
                    <button type="button" class="dep-model-picker-row" data-pick-remote="${escapeHtml(typed)}">
                        <span class="dep-model-picker-id">Use "${escapeHtml(typed)}"</span>
                        <span class="dep-model-picker-ctx">Custom ID</span>
                    </button>`);
            }

            if (!typed) {
                const pinnedIds = [...new Set([
                    currentVal,
                    routing?.model,
                    routing?.helperModel,
                    ...remoteMru,
                    ...starters.map(s => s.id),
                ].filter(Boolean))];
                const byId = new Map(catalog.map(m => [m.id, m]));
                for (const id of pinnedIds.slice(0, 8)) {
                    const hit = byId.get(id);
                    const ctxPill = formatCtxPill(hit?.contextLength);
                    rows.push(`
                        <button type="button" class="dep-model-picker-row ${id === currentVal ? 'is-active' : ''}" data-pick-remote="${escapeHtml(id)}">
                            <span class="dep-model-picker-id">${escapeHtml(id)}</span>
                            <span class="dep-model-picker-ctx">${escapeHtml(ctxPill || (remoteMru.includes(id) ? 'Recent' : 'Suggested'))}</span>
                        </button>`);
                }
            }

            const filtered = filterRemoteModels(catalog, typed, { cap: MODEL_PICKER_CAP });
            const seenInPinned = !typed ? new Set([
                currentVal, routing?.model, routing?.helperModel, ...remoteMru, ...starters.map(s => s.id),
            ].filter(Boolean)) : new Set();

            for (const m of filtered.items) {
                if (seenInPinned.has(m.id)) continue;
                const ctxPill = formatCtxPill(m.contextLength);
                rows.push(`
                    <button type="button" class="dep-model-picker-row ${m.id === currentVal ? 'is-active' : ''}" data-pick-remote="${escapeHtml(m.id)}">
                        <span class="dep-model-picker-id" title="${escapeHtml(m.id)}">${escapeHtml(m.id)}</span>
                        ${ctxPill ? `<span class="dep-model-picker-ctx">${escapeHtml(ctxPill)}</span>` : ''}
                    </button>`);
            }

            if (loading) {
                metaEl.textContent = `Loading models from ${providerLabel}…`;
            } else if (loadErr) {
                metaEl.textContent = `${loadErr} — type any model ID above to use it.`;
            } else if (filtered.totalMatched > MODEL_PICKER_CAP) {
                metaEl.textContent = `Showing ${MODEL_PICKER_CAP} of ${filtered.totalMatched} matching models — refine search to narrow.`;
            } else if (catalog.length > 0) {
                metaEl.textContent = `${filtered.totalMatched} of ${catalog.length} models`;
            } else {
                metaEl.textContent = 'Type any model ID to select it.';
            }

            listEl.innerHTML = rows.join('') || '<div class="dep-muted dep-text-xs">No matching models. Type a model ID above.</div>';
            listEl.querySelectorAll('[data-pick-remote]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const picked = btn.dataset.pickRemote ?? '';
                    closeFn?.();
                    await applyRoutingPatch(
                        isHelper ? { helperModel: picked } : { model: picked },
                        isHelper ? (picked ? `Helper model set to ${picked}` : 'Helper model set to match story model') : `Story model set to ${picked}`,
                    );
                });
            });
        };

        const loadCatalog = async (refresh = false) => {
            loading = true;
            loadErr = '';
            renderPickerList();
            try {
                const res = await api.listRemoteModels({ refresh });
                if (res?.ok && Array.isArray(res.models)) {
                    catalog = res.models;
                    state.remoteModelsCatalog = catalog;
                } else {
                    loadErr = res?.error || 'Could not load model list';
                }
            } catch (err) {
                loadErr = err?.message || 'Could not load model list';
            } finally {
                loading = false;
                renderPickerList();
            }
        };

        openModal({
            title: isHelper ? 'Choose Remote Helper Model' : 'Choose Remote Story Model',
            bodyHtml: `
                <div class="dep-row" style="gap:6px;">
                    <input id="remotePickerSearch" class="dep-input dep-mono" type="search" style="font-size:16px;" placeholder="Search or type model ID…" value="" autocomplete="off" autocapitalize="off" spellcheck="false" />
                    <button id="btnRemotePickerRefresh" type="button" class="dep-chip dep-no-shrink">Refresh</button>
                </div>
                <div id="remotePickerMeta" class="dep-muted dep-text-2xs" style="margin-top:6px;"></div>
                <div id="remotePickerList" class="dep-model-picker-list"></div>`,
            onMount: (body, { close } = {}) => {
                modalBody = body;
                closeFn = close;
                const searchEl = body.querySelector('#remotePickerSearch');
                searchEl?.addEventListener('input', (e) => {
                    query = e.target.value;
                    renderPickerList();
                });
                body.querySelector('#btnRemotePickerRefresh')?.addEventListener('click', () => {
                    void loadCatalog(true);
                });
                renderPickerList();
                if (!catalog.length) void loadCatalog(false);
            },
            onClose: () => {
                modalBody = null;
                closeFn = null;
            },
            buttons: [{ label: 'Close', onClick: (close) => close() }],
        });
    }

    const localModelCards = isAdmin
        ? (models.list?.length
            ? models.list.map(m => `
            <button type="button" class="dep-chip ${m.active ? 'is-active' : ''}" data-model="${escapeHtml(m.id)}" title="${escapeHtml((m.name || m.id) + (m.active ? ' (active)' : ''))}" ${models.switching || !m.available || !canSwitch ? 'disabled' : ''}>
                ${escapeHtml(m.name || m.id)}${m.active ? ' (active)' : ''}
            </button>`).join('')
            : `<span class="dep-muted">${escapeHtml(models.current || (models.checked ? 'No local models detected. Start KoboldCpp (or an OpenAI-compatible local server) and click Refresh.' : 'Loading local models…'))}</span>`)
        : (activeModelName
            ? `<span class="dep-muted">Story model: <strong>${escapeHtml(activeModelName)}</strong> · managed by host</span>`
            : `<span class="dep-muted">${models.checked ? "The host hasn't finished setting up Depart yet." : 'Loading story model…'}</span>`);

    const memberTryNote = () => {
        if (!routing?.apiEnabled) return '';
        if (routing.effectiveTryMode === 'local') return 'Tries stay local on the host.';
        if (routing.effectiveTryMode === 'api-blocked') return 'Tries are disabled on this host while using remote API.';
        return routing.isPrivateEndpoint
            ? `Tries use ${providerLabel} (not saved on this device).`
            : `Tries send prompts to ${providerLabel} (not saved on this device).`;
    };

    const buildStoryModelCardContent = () => {
        if (!apiEnabled) {
            // Pure Local mode: 100% identical to pre-Remote-API layout (zero clutter).
            return `
                <div class="dep-row-wrap">${localModelCards}</div>
                ${isAdmin && models.backend === 'openai-compat' ? '<div class="dep-muted dep-text-xs">Backend: OpenAI-compatible local server</div>' : ''}
                ${models.capabilities ? `<div class="dep-muted dep-text-xs">Format: ${escapeHtml(models.capabilities.label || models.capabilities.promptFormat)} · ${models.capabilities.kvBorrow && models.backend !== 'openai-compat' ? 'KV cache borrow enabled' : 'KV cache borrow off'}${models.capabilities.nCtx ? ` · ${Math.round(models.capabilities.nCtx / 1024)}k ctx` : ''}</div>` : ''}
                ${models.switching ? `<div class="dep-muted">Switching model (${escapeHtml(models.phase || 'working')})…</div>` : ''}`;
        }

        if (!isAdmin) {
            const shownModel = storyIsApi ? (routing.model || 'Configured model') : (activeModelName || 'Local model');
            const originTag = storyIsApi
                ? (routing.isPrivateEndpoint ? `via ${providerLabel}` : `via ${providerLabel} (External API)`)
                : 'local on host';
            return `
                <div class="dep-muted">Story model: <strong>${escapeHtml(shownModel)}</strong> · ${escapeHtml(originTag)} · managed by host</div>
                <div class="dep-muted dep-text-xs" style="margin-top:4px;">${escapeHtml(memberTryNote())}</div>`;
        }

        const routeDisabled = inTry ? 'disabled' : '';
        const noticeHtml = (storyIsApi || helperIsApi)
            ? `<div class="dep-api-notice ${routing.isPrivateEndpoint ? 'is-lan' : ''}">${routing.isPrivateEndpoint
                ? `Private LAN API · ${escapeHtml(providerLabel)}`
                : `External API · Prompts sent to ${escapeHtml(providerLabel)}`}</div>`
            : '';
        const hybridSwitches = isHybrid ? `
            <div class="dep-seg-row">
                <span class="dep-text-xs">Story turns</span>
                <div class="dep-seg" role="group" aria-label="Story turns route">
                    <button type="button" class="dep-seg-btn ${!storyIsApi ? 'is-active' : ''}" data-story-route="local" ${routeDisabled}>Local</button>
                    <button type="button" class="dep-seg-btn ${storyIsApi ? 'is-active' : ''}" data-story-route="api" ${routeDisabled}>Remote API</button>
                </div>
            </div>
            <div class="dep-seg-row">
                <span class="dep-text-xs">Helpers (memory, cards, cast)</span>
                <div class="dep-seg" role="group" aria-label="Helpers route">
                    <button type="button" class="dep-seg-btn ${!helperIsApi ? 'is-active' : ''}" data-helper-route="local" ${routeDisabled}>Local (Free)</button>
                    <button type="button" class="dep-seg-btn ${helperIsApi ? 'is-active' : ''}" data-helper-route="api" ${routeDisabled}>Remote API</button>
                </div>
            </div>` : '';

        const storyProviderDisplay = (routing.provider === 'custom' || routing.isPrivateEndpoint)
            ? providerLabel
            : (providerMeta?.label || providerLabel);
        const storyPickerHtml = storyIsApi ? `
            <div class="dep-card-row">
                <div class="dep-minw-0">
                    <div class="dep-muted dep-text-2xs">Remote story model</div>
                    <div class="dep-mono dep-text-xs" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(routing.model || 'Not selected')}</div>
                </div>
                <button id="btnChangeRemoteStory" type="button" class="dep-chip dep-no-shrink" ${routeDisabled}>Change…</button>
            </div>
            <div class="dep-muted dep-text-xs">${escapeHtml(storyProviderDisplay)} · ${remoteCtxK}k ctx · Pre-read off</div>`
            : `
            <div class="dep-row-wrap">${localModelCards}</div>
            ${models.capabilities ? `<div class="dep-muted dep-text-xs">Format: ${escapeHtml(models.capabilities.label || models.capabilities.promptFormat)} · ${models.capabilities.kvBorrow && models.backend !== 'openai-compat' ? 'KV cache borrow enabled' : 'KV cache borrow off'}${models.capabilities.nCtx ? ` · ${Math.round(models.capabilities.nCtx / 1024)}k ctx` : ''}</div>` : ''}
            ${models.switching ? `<div class="dep-muted">Switching model (${escapeHtml(models.phase || 'working')})…</div>` : ''}`;

        const defaultHelperDisplay = storyIsApi
            ? 'Same as story model'
            : (routing.model ? `${routing.model} (default)` : 'Not selected');
        const helperPickerHtml = helperIsApi ? `
            <div class="dep-card-row" style="padding-top:4px;border-top:1px solid var(--dep-border-faint);">
                <div class="dep-minw-0">
                    <div class="dep-muted dep-text-2xs">Remote helper model</div>
                    <div class="dep-mono dep-text-xs" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(routing.helperModel || defaultHelperDisplay)}</div>
                </div>
                <button id="btnChangeRemoteHelper" type="button" class="dep-chip dep-no-shrink" ${routeDisabled}>Change…</button>
            </div>` : '';

        const tryToggleHtml = isHybrid
            ? `<label class="dep-toggle-row" style="margin-top:2px;">
                <span>Keep Tries local only</span>
                <input id="aiKeepTriesLocal" type="checkbox" ${routing.remoteTries !== 'allow' ? 'checked' : ''} ${routeDisabled} />
               </label>
               <div class="dep-muted dep-text-2xs">${routing.remoteTries !== 'allow'
                   ? 'Tries always stay on your local model — nothing is sent to the remote API.'
                   : 'Tries follow your active Story/Helper route and show an external API warning.'}</div>`
            : `<label class="dep-toggle-row" style="margin-top:2px;">
                <span>Block Tries on remote API</span>
                <input id="aiBlockRemoteTries" type="checkbox" ${routing.remoteTries === 'block' ? 'checked' : ''} ${routeDisabled} />
               </label>
               <div class="dep-muted dep-text-2xs">${routing.remoteTries === 'block'
                   ? 'Tries are disabled until you allow remote Tries or add a local AI model.'
                   : 'Tries stay off disk locally and show an external API warning banner.'}</div>`;

        return `
            ${inTry ? '<div class="dep-muted dep-text-xs">Exit Try to change AI routing or models.</div>' : ''}
            ${noticeHtml}
            ${hybridSwitches}
            ${storyPickerHtml}
            ${helperPickerHtml}
            ${tryToggleHtml}`;
    };

    const activeLen = Object.hasOwn(LENGTH_HINTS, s.length) ? s.length : 'auto';
    const upd = store.state.update || {};
    const verLabel = upd.version ? `v${upd.version}${upd.shortCommit ? ` · ${upd.shortCommit}` : ''}` : '';
    const hasAvailUpdate = Boolean(upd.available);
    const updateCardHtml = isAdmin ? `
        <div class="dep-card">
            <div class="dep-card-row">
                <div class="dep-minw-0">
                    <strong>Updates</strong>
                    ${verLabel ? `<span class="dep-muted dep-mono dep-text-2xs"> ${escapeHtml(verLabel)}</span>` : ''}
                    ${hasAvailUpdate ? '<span class="dep-update-badge is-new" style="margin-left:6px;">Update available</span>' : ''}
                </div>
                <button id="btnOpenUpdate" type="button" class="dep-chip ${hasAvailUpdate ? 'dep-chip-accent' : ''}">${hasAvailUpdate ? 'Review update' : 'Update Depart'}</button>
            </div>
            <label class="dep-toggle-row">
                <span>Check GitHub for updates automatically (daily)</span>
                <input id="aiAutoCheckUpdates" type="checkbox" ${upd.autoCheck ? 'checked' : ''} />
            </label>
            <div class="dep-muted dep-text-xs">${upd.autoCheck
                ? 'Checks GitHub once a day and shows patch notes before you choose whether to install.'
                : 'Offline by default — Depart makes no outbound update checks unless you click Update Depart or enable daily checks.'}</div>
        </div>` : '';

    const existingVoiceBox = bodyEl.querySelector?.('#voiceSettingsSlot')?.querySelector?.('details.dep-voice-settings') || null;
    bodyEl.innerHTML = `
        <div class="dep-card">
            <div class="dep-card-row">
                <strong>${isApiOnly ? 'Story Model (Remote API)' : 'Story Model'}</strong>
                <div class="dep-row dep-no-shrink">
                    ${isAdmin ? '<button id="btnOpenSetup" type="button" class="dep-chip">Setup</button>' : ''}
                    <button id="btnRefreshModels" type="button" class="dep-chip">Refresh</button>
                </div>
            </div>
            ${buildStoryModelCardContent()}
            ${isQwen4 ? `<div class="dep-field" style="margin-top:4px;">
                <label for="aiQwen4Profile">Qwen4 prompt &amp; sampling profile</label>
                <select id="aiQwen4Profile" class="dep-select">
                    ${Object.entries(QWEN4_PROFILES).map(([k, v]) => `
                        <option value="${escapeHtml(k)}" ${(Object.hasOwn(QWEN4_PROFILES, s.qwen4Profile) ? s.qwen4Profile : 'default') === k ? 'selected' : ''}>${escapeHtml(v.label)}</option>`).join('')}
                </select>
            </div>` : ''}
        </div>

        <div id="voiceSettingsSlot"></div>

        <div class="dep-card">
            <div class="dep-card-row">
                <strong>Scene Painting</strong>
                <button id="btnRefreshImgModels" type="button" class="dep-chip">Refresh</button>
            </div>
            ${imgModels.checked && !imgModels.available ? `<div class="dep-muted dep-text-xs">${isAdmin
                ? 'Scene Painting isn’t set up yet. <a class="dep-inline-link" href="/help?step=painting#setup">Set up Scene Painting -&gt;</a>'
                : 'Scene Painting isn’t set up on this host yet.'}</div>` : ''}
            <div class="dep-field">
                <label for="aiStdImgModel">Standard image model</label>
                <select id="aiStdImgModel" class="dep-select">
                    ${(imgModels.standard?.length ? imgModels.standard : [{ id: 'auto', name: 'Auto (default)' }]).map(m => `
                        <option value="${escapeHtml(m.id)}" ${(s.paintStandardModel || 'auto') === m.id ? 'selected' : ''}>${escapeHtml(m.name || m.id)}</option>`).join('')}
                </select>
            </div>
            ${(imgModels.nsfw || []).length ? `
            <div class="dep-field">
                <label for="aiNsfwImgModel">Direct image model</label>
                <select id="aiNsfwImgModel" class="dep-select">
                    <option value="" ${!s.paintNsfwModel ? 'selected' : ''}>Default</option>
                    ${(imgModels.nsfw || []).map(m => `
                        <option value="${escapeHtml(m.id)}" ${s.paintNsfwModel === m.id ? 'selected' : ''}>${escapeHtml(m.name || m.id)}</option>`).join('')}
                </select>
            </div>` : ''}
            <div class="dep-row-wrap">
                ${Object.entries(PAINT_STYLES).map(([k, v]) => `
                    <button type="button" class="dep-chip ${(s.paintStyle || 'cinematic') === k ? 'is-active' : ''}" data-pstyle="${k}">${v.label}</button>`).join('')}
            </div>
            <div class="dep-row-wrap">
                ${[[0, 'Auto steps'], [8, 'Fast (8)'], [9, 'Detailed (9)'], [20, 'High (20)']].map(([st, lbl]) => `
                    <button type="button" class="dep-chip ${(Number(s.paintSteps) || 0) === st ? 'is-active' : ''}" data-psteps="${st}">${lbl}</button>`).join('')}
            </div>
        </div>

        <div class="dep-card">
            <strong>Style &amp; Length</strong>
            <div class="dep-row-wrap">
                ${Object.entries(SAMPLER_PRESETS).map(([k, v]) => `
                    <button type="button" class="dep-chip ${s.style === k ? 'is-active' : ''}" data-style="${k}">${v.label}</button>`).join('')}
            </div>
            <div class="dep-row-wrap" style="margin-top:4px;">
                ${['auto', 'short', 'medium', 'long'].map(k => `
                    <button type="button" class="dep-chip ${activeLen === k ? 'is-active' : ''}" data-len="${k}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}
            </div>
            <div id="aiLengthHint" class="dep-muted dep-text-xs" style="margin-top:4px;">${escapeHtml(LENGTH_HINTS[activeLen])}</div>
        </div>
        <div id="displaySettingsSlot"></div>
        <label class="dep-toggle-row"><span>Skip thinking tags</span><input type="checkbox" data-set="skipThinking" ${s.skipThinking !== false ? 'checked' : ''} /></label>
        <label class="dep-toggle-row"><span>Fresh phrasing guard</span><input type="checkbox" data-set="freshPhrasing" ${s.freshPhrasing !== false ? 'checked' : ''} /></label>
        <div class="dep-toggle-block">
            <label class="dep-toggle-row"><span>Offer story events</span><input type="checkbox" data-set="eventOffers" ${s.eventOffers ? 'checked' : ''} /></label>
            <div class="dep-muted dep-text-xs dep-toggle-caption">Every few turns, ask if you want a twist, peril or surprise. Nothing happens unless you pick one.</div>
        </div>
        <div class="dep-field">
            <label for="aiRules">Narrator Rules</label>
            <textarea id="aiRules" class="dep-input" rows="5">${escapeHtml(rulesVal)}</textarea>
            <div class="dep-row-end">
                <button id="btnResetRules" type="button" class="dep-btn dep-btn-sm">Reset defaults</button>
                <button id="btnSaveRules" type="button" class="dep-btn dep-btn-sm dep-btn-primary">Save rules</button>
            </div>
        </div>
        ${updateCardHtml}`;

    const voiceOwnerKey = `${store.state.session.avatar || ''}|${store.state.session.file || ''}|${store.state.session.tryId || ''}|${store.state.session.generation || 0}`;
    const voiceSlot = bodyEl.querySelector('#voiceSettingsSlot');
    if (existingVoiceBox && typeof voiceSlot?.replaceChildren === 'function') {
        if (voices?.autoMode && existingVoiceBox.querySelector?.('select')) existingVoiceBox.querySelector('select').value = voices.autoMode();
        voiceSlot.replaceChildren(existingVoiceBox);
        if (state.lastVoiceSettingsOwner !== voiceOwnerKey) {
            state.lastVoiceSettingsOwner = voiceOwnerKey;
            voices?.refreshSettings?.();
        }
    } else {
        state.lastVoiceSettingsOwner = voiceOwnerKey;
        voices?.mountSettings(voiceSlot);
    }
    const bindControls = ctx.bindSettingControls || bindSettingControls;
    renderDisplaySection({ slotEl: bodyEl.querySelector('#displaySettingsSlot'), store, onSaveSettings, bindControls });

    bodyEl.querySelector('#aiRules')?.addEventListener('input', (e) => {
        state.aiRulesDraft = e.target.value;
    });

    bodyEl.querySelector('#btnOpenSetup')?.addEventListener('click', () => onOpenSetup?.());
    bodyEl.querySelector('#btnOpenUpdate')?.addEventListener('click', () => onOpenUpdate?.());
    bodyEl.querySelectorAll('[data-story-route]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const next = btn.dataset.storyRoute;
            if (!next || next === routing?.storyRoute) return;
            void applyRoutingPatch({ storyRoute: next }, next === 'api' ? 'Story turns switched to Remote API' : 'Story turns switched to Local AI');
        });
    });
    bodyEl.querySelectorAll('[data-helper-route]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const next = btn.dataset.helperRoute;
            if (!next || next === routing?.helperRoute) return;
            void applyRoutingPatch({ helperRoute: next }, next === 'api' ? 'Background helpers switched to Remote API' : 'Background helpers switched to Local AI');
        });
    });
    bodyEl.querySelector('#btnChangeRemoteStory')?.addEventListener('click', () => openRemoteModelPicker('story'));
    bodyEl.querySelector('#btnChangeRemoteHelper')?.addEventListener('click', () => openRemoteModelPicker('helper'));
    bodyEl.querySelector('#aiKeepTriesLocal')?.addEventListener('change', async (e) => {
        const cb = e.target;
        const nextMode = cb.checked ? 'auto' : 'allow';
        cb.disabled = true;
        const ok = await applyRoutingPatch({ remoteTries: nextMode }, nextMode === 'auto' ? 'Tries locked to Local AI' : 'Remote API Tries enabled');
        if (!ok) {
            cb.checked = !cb.checked;
            cb.disabled = false;
        }
    });
    bodyEl.querySelector('#aiBlockRemoteTries')?.addEventListener('change', async (e) => {
        const cb = e.target;
        const nextMode = cb.checked ? 'block' : 'auto';
        cb.disabled = true;
        const ok = await applyRoutingPatch({ remoteTries: nextMode }, nextMode === 'block' ? 'Tries blocked on Remote API' : 'Remote API Tries allowed with warning');
        if (!ok) {
            cb.checked = !cb.checked;
            cb.disabled = false;
        }
    });

    bodyEl.querySelector('#aiAutoCheckUpdates')?.addEventListener('change', async (e) => {
        const cb = e.target;
        const nextVal = Boolean(cb.checked);
        cb.disabled = true;
        try {
            const res = await api.setUpdatePreferences({ autoCheck: nextVal });
            ctx.onUpdatePrefsChanged?.(nextVal);
            if (res?.summary) {
                store.state.update = { ...(store.state.update || {}), ...res.summary };
            } else {
                store.state.update = { ...(store.state.update || {}), autoCheck: nextVal };
            }
            toast(nextVal ? 'Automatic daily GitHub update checks enabled' : 'Automatic update checks turned off', 'ok');
            if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') rerender();
        } catch (err) {
            cb.checked = !nextVal;
            cb.disabled = false;
            toast(err?.message || 'Could not update preference', 'error');
        }
    });
    bodyEl.querySelector('#btnRefreshModels').addEventListener('click', () => onRefreshModels?.());
    const refreshImgBtn = bodyEl.querySelector('#btnRefreshImgModels');
    refreshImgBtn.addEventListener('click', async () => {
        if (refreshImgBtn.disabled) return;
        refreshImgBtn.disabled = true;
        try {
            await painter?.refreshImageModels();
        } finally {
            refreshImgBtn.disabled = false;
        }
        if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') rerender();
    });
    bindControls(bodyEl, {
        store,
        onSaveSettings,
        rerender,
        controls: [
            { sel: '#aiQwen4Profile', kind: 'select', key: 'qwen4Profile' },
            { sel: '#aiStdImgModel', kind: 'select', key: 'paintStandardModel' },
            { sel: '#aiNsfwImgModel', kind: 'select', key: 'paintNsfwModel' },
            { sel: '[data-pstyle]', kind: 'chip', attr: 'pstyle', key: 'paintStyle' },
            { sel: '[data-psteps]', kind: 'chip', attr: 'psteps', key: 'paintSteps', parse: Number },
            { sel: '[data-style]', kind: 'chip', attr: 'style', key: 'style' },
            { sel: '[data-len]', kind: 'chip', attr: 'len', key: 'length', onSet: (val) => {
                store.updateSetting('adaptiveLength', val === 'auto');
                const hint = bodyEl.querySelector('#aiLengthHint');
                if (hint) hint.textContent = LENGTH_HINTS[val] || '';
            } },
            { sel: '[data-set]', kind: 'toggle', attr: 'set' },
        ],
    });
    bodyEl.querySelectorAll('[data-model]').forEach(btn => {
        btn.addEventListener('click', () => onSwitchModel?.(btn.dataset.model));
    });
    bodyEl.querySelector('#btnResetRules').addEventListener('click', async () => {
        state.aiRulesDraft = null;
        store.updateSetting('rules', '');
        await onSaveSettings?.();
        toast('Narrator rules reset', 'ok');
        rerender();
    });
    bodyEl.querySelector('#btnSaveRules').addEventListener('click', async () => {
        const val = bodyEl.querySelector('#aiRules').value.trim();
        state.aiRulesDraft = null;
        store.updateSetting('rules', val === DEFAULT_RULES.trim() ? '' : val);
        await onSaveSettings?.();
        toast('Narrator rules saved', 'ok');
    });
}
