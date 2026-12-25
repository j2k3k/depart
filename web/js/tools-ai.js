/**
 * Story Tools — Tab 4: AI (Story Model, Read Aloud, Scene Painting, Reading & Rules).
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { DEFAULT_RULES, LENGTH_HINTS, SAMPLER_PRESETS, QWEN4_PROFILES } from '../../shared/prompt-presets.mjs';
import { PAINT_STYLES } from './painter.js';
import { renderDisplaySection } from './tools-display.js';
import { bindSettingControls } from './tools.js';

export function renderAiTab(ctx) {
    const { bodyEl, store, api, toast, voices, painter, onSaveSettings, onRefreshModels, onSwitchModel, onOpenSetup, onOpenUpdate, state } = ctx;
    const s = store.activeSettings();
    const { models } = store.state;
    const imgModels = painter?.imageModels || { standard: [], nsfw: [] };
    const rerender = () => renderAiTab(ctx);
    const rulesVal = state.aiRulesDraft !== null ? state.aiRulesDraft : (s.rules || DEFAULT_RULES);

    const isAdmin = store.state.account?.isAdmin !== false;
    const canSwitch = isAdmin && models.canSwitch !== false;
    const activeModelName = models.list?.find(m => m.active)?.name || models.loadedName || models.current || '';
    const isQwen4 = !models.switching && (models.capabilities?.promptFormat
        ? models.capabilities.promptFormat === 'qwen4'
        : /^qwen4(?:[-_.]|$)/i.test(String(activeModelName || '').replace(/^koboldcpp\//i, '').trim()));
    const modelCards = isAdmin
        ? (models.list?.length
            ? models.list.map(m => `
            <button type="button" class="dep-chip ${m.active ? 'is-active' : ''}" data-model="${escapeHtml(m.id)}" title="${escapeHtml((m.name || m.id) + (m.active ? ' (active)' : ''))}" ${models.switching || !m.available || !canSwitch ? 'disabled' : ''}>
                ${escapeHtml(m.name || m.id)}${m.active ? ' (active)' : ''}
            </button>`).join('')
            : `<span class="dep-muted">${escapeHtml(models.current || (models.checked ? 'No local models detected. Start KoboldCpp (or an OpenAI-compatible local server) and click Refresh.' : 'Loading local models…'))}</span>`)
        : (activeModelName
            ? `<span class="dep-muted">Story model: <strong>${escapeHtml(activeModelName)}</strong> · managed by host</span>`
            : `<span class="dep-muted">${models.checked ? "The host hasn't finished setting up Depart yet." : 'Loading story model…'}</span>`);
    const backendNote = isAdmin && models.backend === 'openai-compat'
        ? '<div class="dep-muted dep-text-xs">Backend: OpenAI-compatible local server</div>'
        : '';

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
                : 'Offline by default — Depart makes no outbound connections unless you click Update Depart or enable daily checks.'}</div>
        </div>` : '';

    const existingVoiceBox = bodyEl.querySelector?.('#voiceSettingsSlot')?.querySelector?.('details.dep-voice-settings') || null;
    bodyEl.innerHTML = `
        <div class="dep-card">
            <div class="dep-card-row">
                <strong>Story Model</strong>
                <div class="dep-row dep-no-shrink">
                    ${isAdmin ? '<button id="btnOpenSetup" type="button" class="dep-chip">Setup</button>' : ''}
                    <button id="btnRefreshModels" type="button" class="dep-chip">Refresh</button>
                </div>
            </div>
            <div class="dep-row-wrap">${modelCards}</div>
            ${backendNote}
            ${models.capabilities ? `<div class="dep-muted dep-text-xs">Format: ${escapeHtml(models.capabilities.label || models.capabilities.promptFormat)} · ${models.capabilities.kvBorrow && models.backend !== 'openai-compat' ? 'KV cache borrow enabled' : 'KV cache borrow off'}${models.capabilities.nCtx ? ` · ${Math.round(models.capabilities.nCtx / 1024)}k ctx` : ''}</div>` : ''}
            ${models.switching ? `<div class="dep-muted">Switching model (${escapeHtml(models.phase || 'working')})…</div>` : ''}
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
        <div class="dep-field">
            <label for="aiRules">Narrator Rules</label>
            <textarea id="aiRules" class="dep-input" rows="5">${escapeHtml(rulesVal)}</textarea>
            <div class="dep-row-end">
                <button id="btnResetRules" type="button" class="dep-btn dep-btn-sm">Reset defaults</button>
                <button id="btnSaveRules" type="button" class="dep-btn dep-btn-sm dep-btn-primary">Save rules</button>
            </div>
        </div>
        ${updateCardHtml}`;

    const voiceSlot = bodyEl.querySelector('#voiceSettingsSlot');
    if (existingVoiceBox && typeof voiceSlot?.replaceChildren === 'function') {
        if (voices?.autoMode && existingVoiceBox.querySelector?.('select')) existingVoiceBox.querySelector('select').value = voices.autoMode();
        voiceSlot.replaceChildren(existingVoiceBox);
    } else voices?.mountSettings(voiceSlot);
    const bindControls = ctx.bindSettingControls || bindSettingControls;
    renderDisplaySection({ slotEl: bodyEl.querySelector('#displaySettingsSlot'), store, onSaveSettings, bindControls });

    bodyEl.querySelector('#aiRules')?.addEventListener('input', (e) => {
        state.aiRulesDraft = e.target.value;
    });

    bodyEl.querySelector('#btnOpenSetup')?.addEventListener('click', () => onOpenSetup?.());
    bodyEl.querySelector('#btnOpenUpdate')?.addEventListener('click', () => onOpenUpdate?.());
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
