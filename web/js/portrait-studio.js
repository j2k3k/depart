/**
 * Portrait Studio — one modal for `Tweak…` (base or expression), `Match another character…`
 * and `3 to compare`, plus the 5-tile Expression Contact Sheet on character Story Cards.
 *
 * Candidates live only in relay RAM (`api/relay/paint/staged/<hex>.<ext>`) until Keep. Every exit
 * path (Discard, Try again, Edit request, close, story switch) discards them and scrubs <img src>.
 */
import { NON_REF_MODEL_COPY, orderExpressionSlots, PORTRAIT_FRAMINGS, shortMoodLabel as shortLabel, TRY_PORTRAIT_COPY } from '../../shared/lib/pictures.js';
import { html, raw } from './html.js';
import { normalizeImageUrl } from './painter.js';

export { NON_REF_MODEL_COPY as NON_REF_COPY, TRY_PORTRAIT_COPY as TRY_COPY };
export const NO_BASE_COPY = 'Paint or upload a portrait first.';
const LETTERS = ['A', 'B', 'C'];
const ON = raw(' disabled');

const pic = (url, cls, alt) => {
    const u = normalizeImageUrl(url);
    return u ? html`<img class="${cls}" src="${u}" alt="${alt}" />` : '';
};
const scrub = (root) => root?.querySelectorAll?.('img').forEach(i => i.removeAttribute('src'));

/* ------------------------------------------------------------------ */
/* Expression Contact Sheet                                           */
/* ------------------------------------------------------------------ */
export function expressionSheetModel({ slots = [], posePortraits = {}, staged = {}, busyKeys = [] } = {}) {
    const busy = new Set(busyKeys);
    const activeBusy = busyKeys[0] || '';
    const tiles = orderExpressionSlots(slots).map((slot) => {
        const st = Object.hasOwn(staged, slot.key) ? staged[slot.key] : null;
        const rec = Object.hasOwn(posePortraits, slot.key) && posePortraits[slot.key]?.url ? posePortraits[slot.key] : null;
        const state = busy.has(slot.key) ? 'busy' : st?.failed ? 'failed' : st?.url ? 'new' : rec ? 'filled' : 'empty';
        const queued = state === 'busy' && slot.key !== activeBusy;
        return { slot, rec, staged: st, state, queued, url: (state === 'new' ? st.url : rec?.url) || '' };
    });
    return {
        tiles,
        total: tiles.length,
        filled: tiles.filter(t => t.rec).length,
        missing: tiles.filter(t => !t.rec && t.state !== 'new' && t.state !== 'busy').map(t => t.slot),
        newKeys: tiles.filter(t => t.state === 'new').map(t => t.slot.key),
    };
}

function chip(act, label, { tone = '', paint = false, locked = false, disabled = false, painting = false, title = '' } = {}) {
    const cls = `dep-chip${tone ? ` dep-chip-${tone}` : ''}`;
    if (!paint) return html`<button type="button" class="${cls}" data-expr-act="${act}"${disabled ? ON : ''}>${label}</button>`;
    return html`<button type="button" class="${cls}" data-expr-act="${act}" data-paint-action="expr" data-idle-label="${label}"${title ? html` title="${title}"` : ''}${locked ? raw(' data-locked="1"') : ''}${painting ? raw(' data-busy="1"') : ''}${locked || painting ? ON : ''}>${painting ? 'Painting…' : label}</button>`;
}

function renderExpressionActions(sel, { blockedReason = '', painting = false, isTry = false, readOnly = false } = {}) {
    const paint = { paint: true, locked: Boolean(blockedReason || readOnly), painting, title: blockedReason };
    const up = { disabled: isTry || readOnly };
    if (sel?.state === 'new') return [chip('keep', 'Keep', { tone: 'accent', disabled: readOnly || painting }), chip('retry', 'Retry', paint), chip('tweak', 'Tweak...', paint), chip('discard', 'Discard', { tone: 'danger', disabled: painting })];
    if (sel?.state === 'failed') return [chip('retry', 'Retry', paint), chip('upload', 'Upload', up)];
    if (sel?.state === 'filled') return [chip('repaint', 'Repaint', paint), chip('tweak', 'Tweak...', paint), chip('upload', 'Upload', up), chip('remove', 'Remove', { tone: 'danger', disabled: readOnly })];
    if (sel?.state === 'empty') return [chip('paint', 'Paint', paint), chip('upload', 'Upload', up)];
    return [];
}

function renderExpressionSheet(model, sheetOpts = {}) {
    const { selectedKey = '', blockedReason = '', painting = false, readOnly = false } = sheetOpts;
    const sel = model.tiles.find(t => t.slot.key === selectedKey) || model.tiles[0] || null;
    const locked = Boolean(blockedReason || readOnly);
    const paint = { paint: true, locked, painting, title: blockedReason };
    const header = model.newKeys.length
        ? [chip('keep-all', `Keep all new (${model.newKeys.length})`, { tone: 'accent', disabled: readOnly || painting }), chip('discard-new', 'Discard new', { disabled: painting })]
        : (model.missing.length ? [chip('paint-missing', `Paint missing (${model.missing.length})`, { ...paint, tone: 'accent' })] : []);
    const tiles = model.tiles.map((t) => {
        const isSel = t === sel;
        const cls = ['dep-contact-tile', !t.url && 'dep-portrait-empty', isSel && 'is-selected', t.state === 'new' && 'is-new',
            t.state === 'failed' && 'is-failed', t.state === 'busy' && 'is-busy'].filter(Boolean).join(' ');
        return html`<button type="button" class="dep-contact-cell${t.slot.custom ? ' is-custom' : ''}" data-expr-tile="${t.slot.key}" aria-label="${t.slot.label}" aria-pressed="${isSel ? 'true' : 'false'}"><span class="${cls}">${t.url ? pic(t.url, '', '') : '+'}${t.state === 'busy' ? raw(t.queued ? '<span class="dep-contact-queued">Queued</span>' : '<span class="dep-update-spinner"></span>') : ''}</span><span class="dep-contact-cap">${shortLabel(t.slot.label)}</span></button>`;
    });
    const acts = renderExpressionActions(sel, sheetOpts);
    const errMsg = sel?.state === 'failed' ? (sel.staged?.message || '') : '';
    return html`${blockedReason ? html`<div class="dep-muted dep-text-xs">${blockedReason}</div>` : ''}
        ${header.length ? html`<div class="dep-row-wrap">${header}</div>` : ''}
        <div class="dep-contact-sheet" role="group" aria-label="Expression portraits">${tiles}</div>
        ${sel ? html`<div class="dep-contact-divider" data-expr-divider>${sel.slot.label}</div><div class="dep-row-wrap" data-expr-actions>${acts}</div>
        <div class="dep-muted dep-text-xs" data-expr-err${errMsg ? '' : raw(' hidden')}>${errMsg}</div>` : ''}`;
}

/** Full `<details id="cardExpressionsBox">`: summary, contact sheet host, Expression cues, nested Mood words. */
export function renderExpressionBox({ card, slots, model, open = false, sheetOpts = {} }) {
    const name = String(card.comment || 'this character').trim();
    const words = (card.depart_mood_words && typeof card.depart_mood_words === 'object') ? card.depart_mood_words : {};
    const orderedSlots = orderExpressionSlots(slots);
    const dis = sheetOpts.readOnly ? ON : '';
    return html`<details class="dep-studio-box" id="cardExpressionsBox"${open ? raw(' open') : ''}>
        <summary>Expression portraits (${model.filled}/${model.total})</summary>
        <div class="dep-studio-inner">
            <div class="dep-muted dep-text-xs">Optional mood photos. Depart picks the matching one automatically. <small><a class="dep-inline-link" href="/guide#expression-portraits" target="_blank" rel="noopener">Learn more</a></small></div>
            <input id="cardPoseFile" type="file" accept="image/png,image/jpeg,image/webp" hidden${dis} />
            <div class="dep-stack-sm" data-expr-sheet>${renderExpressionSheet(model, sheetOpts)}</div>
            <div class="dep-field">
                <label for="cExprCues">Expression cues (optional)</label>
                <input id="cExprCues" class="dep-input" maxlength="300" placeholder="e.g. ears flatten when upset; always wears goggles" value="${card.depart_expression_cues || ''}"${dis} />
                <small class="dep-muted">Added to every expression painting for this character.</small>
            </div>
            <details class="dep-studio-box">
                <summary>Mood words for ${name}</summary>
                <div class="dep-studio-inner">
                    <small class="dep-muted">Added to the built-in words for this character only.</small>
                    ${orderedSlots.map(s => html`<div class="dep-field"><label for="cMood-${s.key}">${s.label}</label><input id="cMood-${s.key}" class="dep-input" data-mood-words="${s.key}" maxlength="240" placeholder="extra words, comma-separated" value="${Object.hasOwn(words, s.key) ? words[s.key] : ''}"${dis} /></div>`)}
                </div>
            </details>
        </div>
    </details>`;
}

/** Read Expression cues + Mood words inputs (returns `{}` when the box isn't rendered). */
export function readExpressionFields(root) {
    const cuesEl = root?.querySelector?.('#cExprCues');
    if (!cuesEl) return {};
    const moodWords = {};
    root.querySelectorAll('[data-mood-words]').forEach((el) => {
        const v = String(el.value || '').trim();
        if (v) moodWords[el.dataset.moodWords] = v;
    });
    return { depart_expression_cues: cuesEl.value, depart_mood_words: moodWords };
}

/**
 * Bind the contact sheet. ctx: { store, painter, toast, openModal, state, card, cardUid, bookName, slots,
 * isTry, readOnly, blockedReason, saveCardBeforePaint, rerender, openLightbox }
 */
export function mountExpressionBox(root, ctx) {
    const box = root?.querySelector?.('#cardExpressionsBox');
    if (!box) return;
    const host = box.querySelector?.('[data-expr-sheet]');
    if (!host) return;
    const fileEl = box.querySelector?.('#cardPoseFile');
    const { painter, state, cardUid, bookName } = ctx;
    const done = () => ctx.rerender?.();
    let pendingSlot = null;
    let committing = false;
    const keepPoses = async (keys, triggerBtn) => {
        if (committing || !keys.length) return;
        committing = true;
        if (triggerBtn) triggerBtn.disabled = true;
        try {
            await painter.keepStagedPoses(cardUid, keys, done, { bookName });
        } finally {
            committing = false;
            if (triggerBtn?.isConnected) triggerBtn.disabled = false;
        }
    };
    const liveCard = () => (typeof ctx.getCard === 'function' ? ctx.getCard() : ctx.card);
    const model = () => expressionSheetModel({
        slots: ctx.slots,
        posePortraits: painter.getCardPosePortraits(liveCard()),
        staged: painter.getStagedPoses?.(bookName, cardUid) || {},
        busyKeys: painter.busyPoseKeys?.(bookName, cardUid) || [],
    });
    const opts = () => ({ selectedKey: state.cardExprSel, blockedReason: ctx.blockedReason, painting: Boolean(ctx.store.state.painting), isTry: ctx.isTry, readOnly: ctx.readOnly });
    const paintSlots = async (slots) => {
        if (!slots.length || ctx.blockedReason || ctx.store.state.painting) return;
        if (ctx.saveCardBeforePaint && !(await ctx.saveCardBeforePaint())) return;
        await painter.paintMissingExpressions(cardUid, slots, done, { bookName });
    };
    box.addEventListener('toggle', () => { state.cardExprOpen = Boolean(box.open); });
    host.addEventListener('click', async (e) => {
        const m = model();
        const tileBtn = e.target.closest?.('[data-expr-tile]');
        if (tileBtn) {
            const t = m.tiles.find(x => x.slot.key === tileBtn.dataset.exprTile);
            if (!t) return;
            const curSelKey = (m.tiles.find(x => x.slot.key === state.cardExprSel) || m.tiles[0])?.slot?.key || '';
            if (curSelKey === t.slot.key && t.url) ctx.openLightbox?.(t.url);
            else {
                state.cardExprSel = t.slot.key;
                const btns = Array.from(host.querySelectorAll?.('[data-expr-tile]') || []);
                const divEl = host.querySelector?.('[data-expr-divider]');
                const actEl = host.querySelector?.('[data-expr-actions]');
                const errEl = host.querySelector?.('[data-expr-err]');
                if (btns.length && divEl && actEl) {
                    for (const b of btns) {
                        const on = b.dataset.exprTile === t.slot.key;
                        b.setAttribute?.('aria-pressed', on ? 'true' : 'false');
                        b.querySelector?.('.dep-contact-tile')?.classList?.toggle?.('is-selected', on);
                    }
                    divEl.textContent = t.slot.label;
                    actEl.innerHTML = String(html`${renderExpressionActions(t, opts())}`);
                    if (errEl) {
                        const errMsg = t.state === 'failed' ? (t.staged?.message || '') : '';
                        errEl.textContent = errMsg;
                        errEl.hidden = !errMsg;
                    }
                } else {
                    scrub(host);
                    host.innerHTML = String(renderExpressionSheet(m, opts()));
                }
            }
            return;
        }
        const btn = e.target.closest?.('[data-expr-act]');
        if (!btn || btn.disabled) return;
        state.cardExprOpen = true;
        const sel = m.tiles.find(t => t.slot.key === state.cardExprSel) || m.tiles[0];
        const slot = sel?.slot;
        switch (btn.dataset.exprAct) {
            case 'paint-missing': return paintSlots(m.missing);
            case 'paint': case 'repaint': case 'retry': return slot && paintSlots([slot]);
            case 'keep': return slot && keepPoses([slot.key], btn);
            case 'keep-all': return keepPoses(m.newKeys, btn);
            case 'discard': scrub(host); painter.discardStagedPoses(bookName, cardUid, [slot.key]); return done();
            case 'discard-new': scrub(host); painter.discardStagedPoses(bookName, cardUid, m.newKeys); return done();
            case 'upload':
                if (ctx.isTry || ctx.readOnly || !fileEl) return;
                pendingSlot = slot; fileEl.value = ''; fileEl.click();
                return;
            case 'remove':
                if (!globalThis.confirm?.(`Remove ${slot.label} portrait?`)) return;
                return painter.removeCardPortrait(cardUid, done, { bookName, poseKey: slot.key });
            case 'tweak':
                if (ctx.saveCardBeforePaint && !(await ctx.saveCardBeforePaint())) return;
                return openPortraitStudio({ ...ctx, card: liveCard(), mode: 'tweak', slot, startUrl: sel.url, onUpdated: done });
            default: return undefined;
        }
    });
    fileEl?.addEventListener('change', async () => {
        const file = fileEl.files?.[0];
        const slot = pendingSlot;
        pendingSlot = null;
        if (!file || !slot) return;
        painter.discardStagedPoses?.(bookName, cardUid, [slot.key]);
        await painter.uploadCardPortrait(cardUid, file, done, { bookName, poseKey: slot.key, poseLabel: slot.label });
    });
}

/* ------------------------------------------------------------------ */
/* Portrait Studio modal                                              */
/* ------------------------------------------------------------------ */
function studioSources({ store, painter, card, cardUid, bookName = '', slot = null, startUrl = '' }) {
    const name = String(card.comment || 'Character').trim();
    const base = painter.getCardPortrait(card);
    const poses = painter.getCardPosePortraits(card);
    const own = [];
    const thisUrl = slot ? (startUrl || poses[slot.key]?.url || '') : (base?.url || '');
    if (thisUrl) own.push({ id: 'this', label: 'This portrait', url: thisUrl, owner: name });
    if (slot && base?.url) own.push({ id: 'base', label: `${name} — Portrait`, url: base.url, owner: name });
    for (const s of orderExpressionSlots(painter.getExpressionSlots())) {
        if (s.key !== slot?.key && poses[s.key]?.url) own.push({ id: `pose:${s.key}`, label: `${name} — ${shortLabel(s.label)}`, url: poses[s.key].url, owner: name });
    }
    const others = [];
    for (const row of store.getAllBookEntries?.() || []) {
        const e = row.entry;
        if (!e || e.disable || e.depart_type === 'location') continue;
        if (Number(e.uid) === Number(cardUid) && (row.book || '') === bookName) continue;
        const p = painter.getCardPortrait(e);
        const owner = String(e.comment || '').trim();
        if (p?.url && owner) others.push({ id: `card:${row.book || ''}:${e.uid}`, label: owner, url: p.url, owner, other: true });
    }
    return { own, others };
}

/** ctx: { openModal, painter, store, toast, card, cardUid, bookName, mode: 'tweak'|'derive', slot?, startUrl?, onUpdated? } */
export function openPortraitStudio(ctx) {
    const { openModal, painter, store, toast, cardUid, bookName = '', slot = null } = ctx;
    if (typeof openModal !== 'function') return false;
    const name = String(ctx.card?.comment || 'Character').trim();
    const { own, others } = studioSources(ctx);
    const all = [...own, ...others];
    if (!all.length) { toast?.(NO_BASE_COPY, 'info'); return false; }
    const draft = { sourceId: ((ctx.mode === 'derive' && others[0]) || own[0] || others[0]).id, request: '', count: 1, framing: 'chest-up' };
    let step = 'compose';
    let cands = [];
    let sel = 0;
    let confirming = false;
    let saving = false;
    let closed = false;
    let syncing = false;
    let bodyEl = null;
    let ui = null;
    let unhook = null;
    let progress = { done: 0, total: 1, etaSeconds: 0 };
    const src = () => all.find(s => s.id === draft.sourceId) || all[0];
    const modalTitle = () => (src().other
        ? `Match another character — ${name}`
        : (slot ? `Tweak ${shortLabel(slot.label)} — ${name}` : `Tweak portrait — ${name}`));
    const title = modalTitle();
    const progressText = () => {
        const eta = progress.etaSeconds > 0 ? ` (~${progress.etaSeconds}s)` : '';
        return progress.total > 1 ? `Painting version ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…${eta}` : `Painting…${eta}`;
    };
    const discardCands = () => {
        scrub(bodyEl);
        if (cands.length) painter.discardStaged?.(cands.map(c => c.url));
        cands = [];
    };
    const readCompose = () => {
        const req = bodyEl?.querySelector('#psRequest');
        if (req) draft.request = req.value.trim().slice(0, 300);
        const fr = bodyEl?.querySelector('#psFraming');
        if (fr) draft.framing = fr.value;
    };
    const setButtons = (btns, question = '') => {
        syncing = true;
        try { ui.setButtons(btns); } finally { syncing = false; }
        if (question && ui.footerEl) {
            const q = globalThis.document?.createElement?.('span');
            if (q) { q.className = 'dep-muted dep-text-xs dep-modal-confirm-q'; q.textContent = question; ui.footerEl.prepend(q); }
        }
    };

    function composeHtml() {
        const s = src();
        const opt = o => html`<option value="${o.id}"${o.id === s.id ? raw(' selected') : ''}>${o.label}</option>`;
        return html`<div class="dep-stack-sm">
            <div class="dep-cand-stage">${pic(s.url, 'dep-cand-hero', s.label)}</div>
            <div class="dep-field"><label for="psSource">Start from</label>
                <select id="psSource" class="dep-select">${own.map(opt)}${others.length ? html`<optgroup label="Another character">${others.map(opt)}</optgroup>` : ''}</select></div>
            <div class="dep-field"><label for="psRequest">${s.other ? 'Anything else? (optional)' : 'What should change?'}</label>
                <textarea id="psRequest" class="dep-input" rows="2" maxlength="300" placeholder="e.g. add round glasses, shorter hair, warmer smile">${draft.request}</textarea>
                ${s.other ? html`<small class="dep-muted">Matches ${s.owner}'s species &amp; art style; ${name}'s Appearance sets the base details (notes here take priority).</small>` : ''}
                <small><a class="dep-inline-link" href="/guide#portrait-tweak" target="_blank" rel="noopener">Learn more</a></small></div>
            <div class="dep-field"><label id="psVersionsLbl">Versions</label>
                <div class="dep-row-wrap dep-cand-actions" role="radiogroup" aria-labelledby="psVersionsLbl">${[1, 3].map(n => html`<button type="button" class="dep-chip${draft.count === n ? ' is-active' : ''}" role="radio" aria-checked="${draft.count === n ? 'true' : 'false'}" data-ps-count="${n}">${n === 1 ? '1 version' : '3 to compare'}</button>`)}</div></div>
            <details class="dep-studio-box"><summary>Advanced</summary><div class="dep-studio-inner"><div class="dep-field"><label for="psFraming">Framing</label>
                <select id="psFraming" class="dep-select">${Object.values(PORTRAIT_FRAMINGS).map(f => html`<option value="${f.id}"${f.id === draft.framing ? raw(' selected') : ''}>${f.label}</option>`)}</select></div></div></details>
        </div>`;
    }
    const pickTiles = () => [...cands.map((c, i) => ({ url: c.url, cap: cands.length > 1 ? LETTERS[i] : 'New' })), { url: src().url, cap: 'Original' }];
    function pickHtml() {
        const tiles = pickTiles();
        const cur = tiles[sel] || tiles[0];
        return html`<div class="dep-stack-sm">
            <div class="dep-cand-stage">${pic(cur.url, 'dep-cand-hero', cur.cap)}</div>
            <div class="dep-cand-strip" role="radiogroup" aria-label="Versions">${tiles.map((t, i) => html`<button type="button" class="dep-contact-cell" role="radio" aria-checked="${i === sel ? 'true' : 'false'}" data-ps-pick="${i}"><span class="dep-contact-tile${i === sel ? ' is-selected' : ''}">${pic(t.url, '', t.cap)}</span><span class="dep-contact-cap">${t.cap}</span></button>`)}</div>
            <div class="dep-row-wrap dep-items-center dep-text-xs">${draft.request ? html`<span class="dep-muted">“${draft.request}” ·</span> ` : ''}<button type="button" class="dep-link-btn" data-ps-edit>Edit request</button></div>
        </div>`;
    }
    function renderFooter() {
        if (step === 'compose') {
            ui.footerEl?.classList?.remove?.('dep-cand-actions');
            const s = src();
            const blocked = Boolean(store.state.painting) || (!s.other && !draft.request);
            setButtons([
                { label: 'Cancel', onClick: close => close() },
                { label: s.other ? `Paint from ${s.owner}` : 'Paint tweak', primary: true, disabled: blocked, onClick: () => { void runPaint(); } },
            ]);
        } else if (step === 'painting') {
            setButtons([{ label: 'Cancel', onClick: () => { void painter.cancelActivePaint({ discardPartial: true }); } }]);
        } else if (confirming) {
            setButtons([
                { label: 'Keep looking', onClick: () => { confirming = false; renderFooter(); } },
                { label: 'Discard', danger: true, onClick: () => { discardCands(); ui.close({ force: true }); } },
            ], `Discard ${cands.length} unsaved version${cands.length === 1 ? '' : 's'}?`);
        } else {
            const keepLabel = saving ? 'Saving…' : (sel >= cands.length ? 'Keep original' : (cands.length > 1 ? `Keep ${LETTERS[sel]}` : 'Keep'));
            setButtons([
                { label: 'Discard all', disabled: saving, onClick: () => { discardCands(); ui.close({ force: true }); } },
                { label: 'Try again', disabled: saving || Boolean(store.state.painting), onClick: () => { discardCands(); void runPaint(); } },
                { label: keepLabel, primary: true, disabled: saving, onClick: () => { void keep(); } },
            ]);
            ui.footerEl?.classList?.add?.('dep-cand-actions');
        }
    }
    function syncPickSelection() {
        const cur = pickTiles()[sel] || pickTiles()[0];
        const hero = bodyEl?.querySelector?.('.dep-cand-hero');
        const btns = Array.from(bodyEl?.querySelectorAll?.('[data-ps-pick]') || []);
        const nextSrc = cur ? normalizeImageUrl(cur.url) : '';
        if (!hero || !btns.length || !nextSrc) return render();
        if (hero.getAttribute?.('src') !== nextSrc) {
            if (typeof hero.setAttribute === 'function') hero.setAttribute('src', nextSrc);
            else hero.src = nextSrc;
        }
        if (typeof hero.setAttribute === 'function') hero.setAttribute('alt', cur.cap);
        else hero.alt = cur.cap;
        for (const b of btns) {
            const on = Number(b.dataset.psPick) === sel;
            b.setAttribute?.('aria-checked', on ? 'true' : 'false');
            b.querySelector?.('.dep-contact-tile')?.classList?.toggle?.('is-selected', on);
        }
        renderFooter();
    }
    function render() {
        if (!bodyEl || closed) return;
        ui?.setTitle?.(modalTitle());
        scrub(bodyEl);
        bodyEl.innerHTML = String(step === 'compose' ? composeHtml()
            : step === 'painting' ? html`<div class="dep-stack-sm"><div class="dep-cand-stage is-busy">${pic(src().url, 'dep-cand-hero', '')}<span class="dep-update-spinner"></span></div><div class="dep-muted dep-text-xs" id="psProgress" aria-live="polite">${progressText()}</div></div>`
                : pickHtml());
        renderFooter();
    }
    async function runPaint() {
        readCompose();
        const s = src();
        if (store.state.painting || (!s.other && !draft.request)) return;
        step = 'painting';
        confirming = false;
        progress = { done: 0, total: draft.count, etaSeconds: 0 };
        render();
        const out = await painter.paintPortraitVariants({
            cardUid, bookName, slot, source: s, mode: s.other ? 'derive' : 'tweak',
            request: draft.request, count: draft.count, framing: draft.framing,
            onProgress: (p) => {
                progress = { ...progress, ...p };
                const el = bodyEl?.querySelector?.('#psProgress');
                if (el) el.textContent = progressText();
            },
        });
        const got = (out?.results || []).filter(r => r?.url);
        if (closed) { painter.discardStaged?.(got.map(r => r.url)); return; }
        if (out?.cancelled || !got.length) {
            painter.discardStaged?.(got.map(r => r.url));
            step = 'compose';
            return render();
        }
        cands = got;
        sel = 0;
        step = 'pick';
        render();
    }
    async function keep() {
        if (saving) return;
        if (sel >= cands.length) { discardCands(); ui.close({ force: true }); return; }
        const pick = cands[sel];
        saving = true;
        renderFooter();
        let out;
        try {
            out = await painter.commitStagedPortraits({
                cardUid, bookName,
                picks: [{ slotKey: slot?.key || '', label: slot?.label || '', url: pick.url, prompt: pick.prompt, seed: pick.seed }],
                discardUrls: cands.filter(c => c !== pick).map(c => c.url),
            });
        } finally {
            saving = false;
        }
        if (closed) return;
        if (out?.status === 'saved') {
            cands = [];
            toast?.(slot ? `${shortLabel(slot.label)} updated` : 'Portrait updated', 'ok');
            ui.close({ force: true });
            ctx.onUpdated?.();
        } else if (out?.status === 'conflicted') {
            cands = [];
            ui.close({ force: true });
            ctx.onUpdated?.();
        } else if (out?.consumed) {
            cands = [];
            confirming = false;
            step = 'compose';
            render();
        } else {
            renderFooter();
        }
    }

    return openModal({
        title,
        bodyHtml: '',
        buttons: [],
        canClose: () => {
            if (syncing || closed) return true;
            if (saving) return false;
            if (step === 'pick' && cands.length && !confirming) { confirming = true; renderFooter(); return false; }
            return true;
        },
        onClose: () => {
            closed = true;
            ui?.footerEl?.classList?.remove?.('dep-cand-actions');
            unhook?.();
            if (step === 'painting') void painter.cancelActivePaint({ discardPartial: true });
            discardCands();
        },
        onMount: (body, api) => {
            bodyEl = body;
            ui = api;
            unhook = painter.onSessionClear?.(() => { discardCands(); ui.close({ force: true }); }) || null;
            body.addEventListener('change', (e) => {
                if (e.target?.id === 'psSource') { readCompose(); draft.sourceId = e.target.value; render(); }
            });
            body.addEventListener('input', (e) => {
                if (e.target?.id === 'psRequest' && step === 'compose') { readCompose(); renderFooter(); }
            });
            body.addEventListener('click', (e) => {
                const countBtn = e.target.closest?.('[data-ps-count]');
                if (countBtn) {
                    draft.count = Number(countBtn.dataset.psCount) === 3 ? 3 : 1;
                    const btns = Array.from(body.querySelectorAll?.('[data-ps-count]') || []);
                    if (btns.length) {
                        for (const b of btns) {
                            const on = Number(b.dataset.psCount) === draft.count;
                            b.classList?.toggle?.('is-active', on);
                            b.setAttribute?.('aria-checked', on ? 'true' : 'false');
                        }
                    } else {
                        readCompose();
                        render();
                    }
                    return;
                }
                const pickBtn = e.target.closest?.('[data-ps-pick]');
                if (pickBtn) { sel = Number(pickBtn.dataset.psPick) || 0; confirming = false; syncPickSelection(); return; }
                if (e.target.closest?.('[data-ps-edit]')) { discardCands(); confirming = false; step = 'compose'; render(); }
            });
            render();
        },
    });
}
