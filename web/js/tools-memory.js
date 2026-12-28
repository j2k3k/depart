/**
 * Story Tools — Tab 3: Memory (Continuity Worker, Summary, World State Facts).
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { WINDOW_PRESETS } from '../../shared/prompt-presets.mjs';
import { bindSettingControls } from './tools.js';

export function renderMemoryTab(ctx) {
    const { bodyEl, store, continuity, onSaveSettings } = ctx;
    const s = store.activeSettings();
    const meta = store.getMeta();
    const memories = Array.isArray(meta.memories) ? meta.memories : [];
    const canUpdateSummary = continuity?.canUpdateSummary
        ? continuity.canUpdateSummary()
        : memories.some(m => !m.manual && !m.dirty && m.text);
    const storySummary = String(meta.storySummary || '').trim();
    const total = store.getMessages().length;
    const pending = continuity ? continuity.pendingMemoryCount() : 0;
    const busy = !!continuity?.memoryBusy;
    const rerender = () => renderMemoryTab(ctx);

    const nCtx = Number(store.state.nCtx || 32768);
    const isRemoteStory = Boolean(store.state.models?.routing?.apiEnabled && store.state.models.routing.storyRoute === 'api');
    const presetTokensFor = (k, v) => {
        if (k === 'full' && isRemoteStory && nCtx > 0) return nCtx;
        if (isRemoteStory && nCtx > 0) return Math.min(v.tokens, nCtx);
        return v.tokens;
    };

    bodyEl.innerHTML = `
        <div class="dep-card">
            <div class="dep-card-row">
                <strong>Story Window</strong>
                <span class="dep-mono dep-muted">${total} passages</span>
            </div>
            <div class="dep-row-wrap">
                ${Object.entries(WINDOW_PRESETS).map(([k, v]) => `
                    <button type="button" class="dep-chip ${s.windowPreset === k ? 'is-active' : ''}" data-win="${k}">${v.label} (${Math.round(presetTokensFor(k, v) / 1024)}k)</button>
                `).join('')}
            </div>
        </div>

        <div class="dep-card">
            <div class="dep-card-row">
                <strong>Memory &amp; Continuity</strong>
                <span id="memPendingStatus" class="dep-muted">${pending ? `${pending} block${pending === 1 ? '' : 's'} pending` : 'Up to date'}</span>
            </div>
            ${busy ? `<div id="memProgressLine" class="dep-muted" style="color:var(--dep-accent);">${escapeHtml(continuity.memoryProgress || 'Working…')}</div>` : ''}
            <div class="dep-row-wrap">
                <button id="btnCatchUpMem" type="button" class="dep-chip dep-chip-accent" ${busy || store.state.generating.active || pending === 0 ? 'disabled' : ''}>Catch up memories${pending ? ` (${pending})` : ''}</button>
                <button id="btnUpdateSum" type="button" class="dep-chip" ${busy || store.state.generating.active || !canUpdateSummary ? 'disabled' : ''}>Update summary</button>
                <button id="btnRebuildMem" type="button" class="dep-chip dep-chip-danger" ${busy || store.state.generating.active ? 'disabled' : ''}>Rebuild</button>
            </div>
            ${memories.length === 0 && pending === 0 ? '<div class="dep-muted dep-text-2xs">Memories start once earlier passages move out of the AI\'s active window.</div>' : ''}
            ${storySummary ? `<div id="memSummaryPreview" class="dep-muted dep-text-xs" style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;"><strong style="color:var(--dep-text);">Summary:</strong> ${escapeHtml(storySummary)}</div>` : ''}
        </div>

        <div id="factsEditorSlot"></div>

        <label class="dep-toggle-row"><span>Memory system</span><input type="checkbox" data-set="memoryEnabled" ${s.memoryEnabled !== false ? 'checked' : ''} /></label>
        <label class="dep-toggle-row"><span>Steady window (prompt cache pinning)</span><input type="checkbox" data-set="steadyWindow" ${s.steadyWindow !== false ? 'checked' : ''} /></label>
        <label class="dep-toggle-row"><span>4K extra story buffer (32k+ models)</span><input type="checkbox" data-set="storyBuffer" ${s.storyBuffer !== false ? 'checked' : ''} /></label>
        <label class="dep-toggle-row"><span>Place Story Cards near the scene</span><input type="checkbox" data-set="stableCards" ${s.stableCards !== false ? 'checked' : ''} /></label>

        <div class="dep-card">
            <strong>Memory Bank (${memories.length})</strong>
            ${memories.length ? memories.slice(-12).reverse().map(m => `
                <div style="padding:8px 0; border-top:1px solid var(--dep-border);">
                    <div class="dep-card-row">
                        <span class="dep-muted dep-text-2xs">${m.title ? `<strong style="color:var(--dep-text);">${escapeHtml(m.title)}</strong> &middot; ` : ''}Passages ${(Number.isFinite(Number(m.from)) ? Math.trunc(Number(m.from)) : 0) + 1}–${(Number.isFinite(Number(m.to)) ? Math.trunc(Number(m.to)) : 0) + 1}${m.manual ? ' · edited' : ''}${m.dirty ? ' · outdated' : ''}</span>
                        <button type="button" class="dep-chip" data-edit-mem="${escapeHtml(m.id || '')}">Edit</button>
                    </div>
                    <div style="font-size:13px; margin-top:3px;">${escapeHtml(m.text || '(Empty)')}</div>
                </div>`).join('') : '<div class="dep-muted">No archived memory blocks yet.</div>'}
        </div>`;

    (ctx.bindSettingControls || bindSettingControls)(bodyEl, {
        store,
        onSaveSettings,
        rerender,
        controls: [
            { sel: '[data-win]', kind: 'chip', attr: 'win', key: 'windowPreset', rerender: true },
            { sel: '[data-set]', kind: 'toggle', attr: 'set' },
        ],
    });
    bodyEl.querySelector('#btnCatchUpMem').addEventListener('click', () => continuity?.catchUpMemories());
    bodyEl.querySelector('#btnUpdateSum').addEventListener('click', () => continuity?.updateStorySummary());
    bodyEl.querySelector('#btnRebuildMem').addEventListener('click', () => continuity?.rebuildAllMemories());
    bodyEl.querySelectorAll('[data-edit-mem]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const mem = memories.find(m => m.id === btn.dataset.editMem);
            if (!mem) return;
            const next = globalThis.prompt?.('Edit memory block:', mem.text || '');
            if (next !== null && next.trim()) await continuity?.editMemoryBlock(mem.id, next);
        });
    });

    continuity?.renderFactsEditor(bodyEl.querySelector('#factsEditorSlot'));
}
