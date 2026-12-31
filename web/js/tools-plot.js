/**
 * Story Tools — Tab 1: Plot (Live Steering + Collapsible Character & Story Setup).
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { writeManualSummary } from '../../shared/lib/continuity.js';
import { normalizeImageUrl } from './painter.js';
import { transactMeta } from './persistence.js';
import { renderWorldRuleSourceOptions, importWorldRuleChoice } from './world-rules-model.js';

export function renderPlotTab(ctx) {
    ctx.syncRenderKey?.('plot');
    const { bodyEl, store, api, toast, openModal, voices, painter, onSaveMeta, state } = ctx;
    const gen = store.state.session.generation;
    const header = store.getHeader();
    const meta = store.getMeta();
    const cm = header.chat_metadata;
    const playerPort = painter?.getPlayerPortrait?.();
    const playerPortUrl = normalizeImageUrl(playerPort?.url);
    const safeRerender = () => {
        if (store.isCurrent(gen) && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'plot') {
            renderPlotTab(ctx);
        }
    };

    const draft = (state.plotDraft && state.plotDraft.gen === gen) ? state.plotDraft : null;
    const valTitle = draft ? draft.title : (meta.title || store.state.session.file || '');
    const valPlayer = draft ? draft.playerName : (meta.playerName || store.activeSettings().userName || '');
    const valLooks = draft ? draft.playerLooks : (meta.playerLooks || '');
    const valEssentials = draft ? draft.essentials : (meta.essentials || '');
    const valNote = draft ? draft.notePrompt : (cm.note_prompt || '');
    const valNoteDepth = draft ? draft.noteDepth : (Number.isInteger(cm.note_depth) ? String(cm.note_depth) : '4');
    const valSummary = draft ? draft.storySummary : (meta.storySummary || '');
    const valIsolate = draft ? !!draft.isolate : !!meta.isolate;

    function capturePlotDraft() {
        const titleEl = bodyEl.querySelector('#plotTitle');
        if (!titleEl) return null;
        const captured = {
            gen,
            title: titleEl.value,
            playerName: bodyEl.querySelector('#plotPlayer')?.value ?? '',
            playerLooks: bodyEl.querySelector('#plotPlayerLooks')?.value ?? '',
            essentials: bodyEl.querySelector('#plotEssentials')?.value ?? '',
            notePrompt: bodyEl.querySelector('#plotNote')?.value ?? '',
            noteDepth: bodyEl.querySelector('#plotNoteDepth')?.value ?? '4',
            storySummary: bodyEl.querySelector('#plotSummary')?.value ?? '',
            isolate: !!bodyEl.querySelector('#plotIsolate')?.checked,
        };
        state.plotDraft = captured;
        return captured;
    }

    function applyPlotCapturedToMeta(captured, curMeta, curHeader) {
        const curCm = (curHeader.chat_metadata ||= {});
        curMeta.title = captured.title.trim();
        curMeta.playerName = captured.playerName.trim();
        curMeta.playerLooks = captured.playerLooks.trim();
        curMeta.essentials = captured.essentials;
        curCm.note_prompt = captured.notePrompt;
        const rawDepth = String(captured.noteDepth ?? '').trim();
        const parsed = rawDepth === '' ? 4 : Number(rawDepth);
        curCm.note_depth = Number.isFinite(parsed) ? Math.max(0, Math.min(20, Math.trunc(parsed))) : 4;
        const prevSummary = String(curMeta.storySummary || '');
        if (captured.storySummary !== prevSummary) {
            if (curMeta.continuityVersion || (Array.isArray(curMeta.memories) && curMeta.memories.length)) {
                writeManualSummary(curMeta, captured.storySummary);
            } else {
                curMeta.storySummary = captured.storySummary;
            }
        }
        curMeta.isolate = !!captured.isolate;
    }

    const worldRulesStatus = (() => {
        if (meta.worldRules && meta.worldRules.enabled !== false) {
            const tags = [
                meta.worldRules.narrator?.enabled ? 'Narrator' : '',
                (Object.keys(meta.worldRules.voicePerformance?.cues || {}).length || meta.worldRules.voicePresets?.allowDefaultPresets) ? 'Voices' : '',
                meta.worldRules.voiceArchetypes?.enabled ? 'Archetypes' : '',
                (Object.keys(meta.worldRules.voiceTone?.directors || {}).length || Object.keys(meta.worldRules.voiceTone?.presetRoles || {}).length) ? 'Tone' : '',
                Object.keys(meta.worldRules.painter || {}).length ? 'Painter' : '',
            ].filter(Boolean);
            return `Active World Pack: ${escapeHtml(meta.worldRules.name || 'Custom World Rules')}${tags.length ? ` (${tags.join(' · ')})` : ''}`;
        }
        return 'None — generic story (no custom voice or painter rules)';
    })();

    const setupMeta = [
        valPlayer,
        meta.worldRules?.enabled !== false && meta.worldRules?.name ? meta.worldRules.name : '',
    ].filter(Boolean).join(' · ');

    bodyEl.innerHTML = `
        <div class="dep-field">
            <label for="plotTitle">Story title</label>
            <input id="plotTitle" class="dep-input" value="${escapeHtml(valTitle)}" />
        </div>
        <div class="dep-field">
            <label for="plotEssentials">Plot Essentials (always in context)</label>
            <textarea id="plotEssentials" class="dep-input" rows="5">${escapeHtml(valEssentials)}</textarea>
        </div>
        <div class="dep-field">
            <label for="plotNote">Author's Note</label>
            <textarea id="plotNote" class="dep-input" rows="3">${escapeHtml(valNote)}</textarea>
        </div>
        <div class="dep-field">
            <label for="plotSummary">Story Summary</label>
            <textarea id="plotSummary" class="dep-input" rows="4">${escapeHtml(valSummary)}</textarea>
        </div>

        <details class="dep-studio-box" id="plotSetupDisclosure" ${state.plotSetupOpen ? 'open' : ''}>
            <summary>Character &amp; Story Setup${setupMeta ? ` <span class="dep-muted">— ${escapeHtml(setupMeta)}</span>` : ''}</summary>
            <div class="dep-studio-inner">
                <div class="dep-field">
                    <label for="plotPlayer">Your character name</label>
                    <input id="plotPlayer" class="dep-input" value="${escapeHtml(valPlayer)}" />
                </div>
                <div class="dep-card dep-card-compact">
                    <div class="dep-card-row">
                        <div class="dep-row-media">
                            ${playerPortUrl ? `<img id="playerPortraitImg" class="dep-portrait-thumb dep-clickable" src="${escapeHtml(playerPortUrl)}" alt="Player portrait" />` : ''}
                            <div class="dep-minw-0">
                                <strong>Your appearance &amp; portrait</strong>
                                <div class="dep-muted">Used in scene painting &amp; reference tags</div>
                            </div>
                        </div>
                        <div class="dep-row-wrap">
                            <button id="btnPaintPlayerPortrait" type="button" class="dep-chip dep-chip-accent" data-paint-action="player-portrait" data-idle-label="${playerPort?.url ? 'Repaint' : 'Paint'}"${store.state.painting ? ' data-busy="1"' : ''} ${store.state.painting ? 'disabled' : ''}>${store.state.painting ? 'Painting…' : (playerPort?.url ? 'Repaint' : 'Paint')}</button>
                            <button id="btnUploadPlayerPortrait" type="button" class="dep-chip" ${store.state.session.tryId ? 'disabled title="Exit Try to upload saved portrait photos"' : ''}>Upload</button>
                            ${playerPort?.url ? '<button id="btnRemovePlayerPortrait" type="button" class="dep-chip dep-chip-danger">Remove</button>' : ''}
                            <input id="playerPortraitFile" type="file" accept="image/png,image/jpeg,image/webp" hidden />
                        </div>
                    </div>
                    <textarea id="plotPlayerLooks" class="dep-input" rows="2" placeholder="Describe how your character looks…">${escapeHtml(valLooks)}</textarea>
                </div>
                <div class="dep-field">
                    <label for="plotNoteDepth">Author's Note depth</label>
                    <input id="plotNoteDepth" class="dep-input" type="number" min="0" max="20" value="${escapeHtml(String(valNoteDepth))}" />
                </div>
                <label class="dep-toggle-row">
                    <span>Self-contained story (only this story's cards &amp; attached books)</span>
                    <input id="plotIsolate" type="checkbox" ${valIsolate ? 'checked' : ''} />
                </label>
                <div class="dep-card dep-card-compact" id="plotWorldRulesCard">
                    <div class="dep-card-row">
                        <div>
                            <strong>Story World Rules</strong>
                            <div class="dep-muted" id="plotWorldRulesStatus">${worldRulesStatus}</div>
                        </div>
                        <div class="dep-row dep-no-shrink">
                            <button id="btnEditWorldRules" type="button" class="dep-chip dep-chip-accent">Edit rules &amp; voices</button>
                            ${meta.worldRules?.enabled === true
                                ? '<button id="btnClearWorldRules" type="button" class="dep-chip">Use generic</button>'
                                : ''}
                        </div>
                    </div>
                    <div class="dep-row dep-items-center">
                        <select id="plotWorldRulesPicker" class="dep-select dep-flex-1 dep-minw-0">
                            <option value="">Import from another story or pack…</option>
                        </select>
                        <button id="btnImportWorldRules" type="button" class="dep-chip dep-chip-accent dep-no-shrink">Import</button>
                    </div>
                </div>
            </div>
        </details>

        <div class="dep-row-end">
            <button id="btnSavePlot" type="button" class="dep-btn dep-btn-primary">Save Plot</button>
        </div>`;

    const curAvatar = store.state.session.avatar;
    const curFile = store.state.session.file;
    let worldRulesPickerLoaded = false;
    const refreshWorldRulesPicker = () => {
        worldRulesPickerLoaded = true;
        return api.listWorldRuleSources?.().then((data) => {
            if (!store.isCurrent(gen)) return;
            const picker = bodyEl.querySelector('#plotWorldRulesPicker');
            if (!picker || !data) return;
            picker.innerHTML = renderWorldRuleSourceOptions({
                packs: data.packs,
                stories: data.stories,
                selected: picker.value || '',
                emptyLabel: 'Import from another story or pack...',
                excludeAvatar: curAvatar,
                excludeFile: curFile,
                packDetail: 'tags',
            });
        }).catch(() => { worldRulesPickerLoaded = false; });
    };
    const setupDisclosure = bodyEl.querySelector('#plotSetupDisclosure');
    setupDisclosure?.addEventListener('toggle', () => {
        state.plotSetupOpen = !!setupDisclosure.open;
        if (state.plotSetupOpen && !worldRulesPickerLoaded) void refreshWorldRulesPicker();
    });
    if (state.plotSetupOpen) void refreshWorldRulesPicker();
    bodyEl.querySelectorAll('#plotTitle, #plotPlayer, #plotPlayerLooks, #plotEssentials, #plotNote, #plotNoteDepth, #plotSummary, #plotIsolate').forEach(el => {
        el.addEventListener('input', capturePlotDraft);
        el.addEventListener('change', capturePlotDraft);
    });

    bodyEl.querySelector('#btnEditWorldRules')?.addEventListener('click', () => {
        if (typeof openModal !== 'function') return;
        capturePlotDraft();
        state.plotSetupOpen = true;
        void import('./world-rules-ui.js').then(({ openWorldRulesManager }) => {
            openWorldRulesManager({
                store,
                api,
                toast,
                openModal,
                voices,
                onPackSaved: refreshWorldRulesPicker,
                onApplied: async (rules) => {
                    const res = await onSaveMeta?.();
                    if (!res?.conflicted) toast(`Saved World Rules: ${rules.name}`, 'ok');
                    safeRerender();
                    return res;
                },
            });
        }).catch(() => toast('Could not load World Rules editor.', 'error'));
    });

    bodyEl.querySelector('#btnImportWorldRules')?.addEventListener('click', async () => {
        const val = bodyEl.querySelector('#plotWorldRulesPicker')?.value || '';
        if (!val) return toast('Choose a story or rule pack to import', 'info');
        capturePlotDraft();
        state.plotSetupOpen = true;
        let rules;
        try {
            rules = await importWorldRuleChoice(api, val);
        } catch (err) {
            toast(err.message || 'Could not import World Rules', 'error');
            return;
        }
        if (!store.isCurrent(gen)) return;
        if (!rules) return toast('No World Rules found', 'error');
        const out = await transactMeta(store, onSaveMeta, (curMeta) => {
            curMeta.worldRules = rules;
        }, { toast, errorMessage: 'Could not import World Rules' });
        if (out.status === 'saved') toast(`Imported World Rules: ${rules.name}`, 'ok');
        if (out.status === 'saved' || out.status === 'conflicted') safeRerender();
    });

    bodyEl.querySelector('#btnClearWorldRules')?.addEventListener('click', async () => {
        capturePlotDraft();
        state.plotSetupOpen = true;
        const out = await transactMeta(store, onSaveMeta, (curMeta) => {
            curMeta.worldRules = null;
        }, { toast, errorMessage: 'Could not update World Rules' });
        if (out.status === 'saved') toast('Using generic rules for this story', 'ok');
        if (out.status === 'saved' || out.status === 'conflicted') safeRerender();
    });

    bodyEl.querySelector('#playerPortraitImg')?.addEventListener('click', () => {
        const curPort = painter?.getPlayerPortrait?.();
        if (curPort?.url) painter?.openLightbox([{ url: curPort.url, title: `${store.getMeta().playerName || 'Player'} portrait` }], 0);
    });

    bodyEl.querySelector('#btnPaintPlayerPortrait')?.addEventListener('click', async () => {
        state.plotSetupOpen = true;
        const captured = capturePlotDraft();
        await painter?.paintPlayerPortrait?.(() => {
            if (store.isCurrent(gen) && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'plot') {
                capturePlotDraft();
            }
            safeRerender();
        }, captured ? { playerName: captured.playerName.trim(), playerLooks: captured.playerLooks.trim() } : null);
    });

    const playerFileInput = bodyEl.querySelector('#playerPortraitFile');
    bodyEl.querySelector('#btnUploadPlayerPortrait')?.addEventListener('click', () => {
        if (store.state.session.tryId) return;
        if (playerFileInput) { playerFileInput.value = ''; playerFileInput.click(); }
    });
    playerFileInput?.addEventListener('change', async () => {
        const file = playerFileInput.files?.[0];
        if (!file) return;
        state.plotSetupOpen = true;
        capturePlotDraft();
        await painter?.uploadPlayerPortrait?.(file, () => {
            if (store.isCurrent(gen) && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'plot') {
                capturePlotDraft();
            }
            safeRerender();
        });
    });

    bodyEl.querySelector('#btnRemovePlayerPortrait')?.addEventListener('click', async () => {
        if (!globalThis.confirm?.('Remove your player portrait?')) return;
        state.plotSetupOpen = true;
        capturePlotDraft();
        await painter?.removePlayerPortrait?.(() => {
            if (store.isCurrent(gen) && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'plot') {
                capturePlotDraft();
            }
            safeRerender();
        });
    });

    bodyEl.querySelector('#btnSavePlot').addEventListener('click', async () => {
        const captured = capturePlotDraft();
        if (!captured) return;
        const out = await transactMeta(store, onSaveMeta, (curMeta, curHeader) => {
            applyPlotCapturedToMeta(captured, curMeta, curHeader);
        }, { toast, errorMessage: 'Could not save Plot' });
        if (out.status === 'saved' || out.status === 'conflicted') {
            state.plotDraft = null;
            if (out.status === 'saved') toast('Plot saved', 'ok');
            safeRerender();
        }
    });
}
