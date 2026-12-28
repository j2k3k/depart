/**
 * Reusable Picture Cards state (saved in settings.json; RAM overlay inside Try) & Cards-tab UI.
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { pictureCardApplies } from '../../shared/lib/pictures.js';

export function createPictureCardsController({ store, toast, persistStory = null, persistSettings, onRender }) {
    function getPictureCards() {
        if (store.state.session.tryId) {
            const tryMetaCards = store.state.session.lines?.length
                ? store.getMeta()?.tryPictureCards?.cards
                : null;
            if (Array.isArray(tryMetaCards)) return tryMetaCards;
            if (Array.isArray(store.state.trySettingsOverlay?.pictureCards)) {
                return store.state.trySettingsOverlay.pictureCards;
            }
        }
        const raw = store.state.rawSettings?.pictureCards;
        return Array.isArray(raw) ? raw : [];
    }

    async function savePictureCards(nextCards) {
        if (store.state.session.tryId) {
            const clonedNext = structuredClone(nextCards);
            store.state.trySettingsOverlay ||= {};
            const prevOverlay = store.state.trySettingsOverlay.pictureCards;
            store.state.trySettingsOverlay.pictureCards = clonedNext;
            if (store.state.session.lines?.length && typeof persistStory === 'function') {
                const meta = store.getMeta();
                const prevTryMeta = meta.tryPictureCards ? structuredClone(meta.tryPictureCards) : undefined;
                const base = Array.isArray(prevTryMeta?.base)
                    ? structuredClone(prevTryMeta.base)
                    : structuredClone(Array.isArray(store.state.rawSettings?.pictureCards) ? store.state.rawSettings.pictureCards : []);
                const nextIds = new Set(clonedNext.map(c => c?.id).filter(Boolean));
                const removed = [...new Set([
                    ...(Array.isArray(prevTryMeta?.removed) ? prevTryMeta.removed : []),
                    ...base.map(c => c?.id).filter(id => id && !nextIds.has(id)),
                ])];
                meta.tryPictureCards = { base, cards: structuredClone(clonedNext), removed };
                try {
                    await persistStory();
                } catch (err) {
                    if (prevTryMeta === undefined) delete meta.tryPictureCards;
                    else meta.tryPictureCards = prevTryMeta;
                    if (prevOverlay === undefined) delete store.state.trySettingsOverlay.pictureCards;
                    else store.state.trySettingsOverlay.pictureCards = prevOverlay;
                    throw err;
                }
            }
            return 'saved';
        }
        const liveRaw = () => (store.state.rawSettings && typeof store.state.rawSettings === 'object'
            ? store.state.rawSettings
            : (store.state.rawSettings = {}));
        const before = liveRaw();
        const prevCards = Array.isArray(before.pictureCards) ? structuredClone(before.pictureCards) : [];
        const prevRev = before.pictureCardsRevision;
        before.pictureCards = structuredClone(nextCards);
        before.pictureCardsBaseRevision = prevRev;
        before.pictureCardsRevision = typeof prevRev === 'number'
            ? prevRev + 1
            : `rev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
            await persistSettings({ includePictureCards: true });
            return 'saved';
        } catch (err) {
            const cur = liveRaw();
            if (err?.status === 409 && Array.isArray(err.data?.pictureCards)) {
                cur.pictureCards = structuredClone(err.data.pictureCards);
                if (Array.isArray(err.data.pictureCardsRemoved)) cur.pictureCardsRemoved = structuredClone(err.data.pictureCardsRemoved);
                if (err.data.revision !== undefined) cur.pictureCardsRevision = err.data.revision;
                delete cur.pictureCardsBaseRevision;
                toast?.('Picture Cards updated on another device — reloaded latest list.', 'info');
                onRender?.();
                return 'reloaded';
            }
            cur.pictureCards = prevCards;
            if (prevRev === undefined) delete cur.pictureCardsRevision;
            else cur.pictureCardsRevision = prevRev;
            delete cur.pictureCardsBaseRevision;
            throw err;
        } finally {
            delete store.state.rawSettings?.pictureCardsBaseRevision;
        }
    }

    function applicablePictureCards() {
        const { session } = store.state;
        const meta = session.lines.length ? store.getMeta() : {};
        const chats = [session.file, meta.forkOf?.chat].filter(Boolean);
        const here = { avatar: session.avatar, chats };
        return getPictureCards().filter(c => pictureCardApplies(c, here));
    }

    function renderSection(host) {
        if (!host) return;
        const cards = getPictureCards();
        const isTry = !!store.state.session.tryId;
        host.innerHTML = `
            <details class="dep-studio-box">
                <summary>Picture Cards (${cards.length})</summary>
                <div class="dep-studio-inner">
                    <div class="dep-muted">${isTry ? 'Changes here stay in this Try only.' : 'Reusable visual appearance cards automatically applied when painting scenes.'}</div>
                    <div id="picCardList" class="dep-stack-sm"></div>
                    <div class="dep-studio-form" id="picCardForm" hidden>
                        <input id="pcName" class="dep-input" aria-label="Picture Card name" placeholder="Name (e.g. Mira or Brass Automaton)" />
                        <input id="pcKeys" class="dep-input" aria-label="Trigger words" placeholder="Trigger words (comma-separated)" />
                        <textarea id="pcLooks" class="dep-input" rows="2" aria-label="Visual appearance" placeholder="Visual appearance for the painter"></textarea>
                        <input id="pcNote" class="dep-input" aria-label="Optional detail hint" placeholder="Optional detail hint (e.g. lantern glow)" />
                        <label class="dep-toggle-row"><span>Named character (only when in scene)</span><input id="pcNamed" type="checkbox" checked /></label>
                        <div class="dep-row-end">
                            <button id="pcCancel" type="button" class="dep-btn dep-btn-sm">Cancel</button>
                            <button id="pcSave" type="button" class="dep-btn dep-btn-sm dep-btn-primary">Save</button>
                        </div>
                    </div>
                    <button id="btnAddPicCard" type="button" class="dep-btn dep-btn-sm">+ Picture Card</button>
                </div>
            </details>`;

        const listEl = host.querySelector('#picCardList');
        const formEl = host.querySelector('#picCardForm');
        const addBtn = host.querySelector('#btnAddPicCard');
        let editIdx = -1;
        let savingPicCard = false;

        function drawList() {
            const cur = getPictureCards();
            const sum = host.querySelector('summary');
            if (sum) sum.textContent = `Picture Cards (${cur.length})`;
            listEl.innerHTML = cur.length ? cur.map((c, i) => `
                <div class="dep-card dep-card-compact">
                    <div class="dep-card-row">
                        <strong>${escapeHtml(c.name || 'Untitled')}</strong>
                        <div class="dep-row">
                            <button type="button" class="dep-chip" data-pc-edit="${i}">Edit</button>
                            <button type="button" class="dep-chip dep-chip-danger" data-pc-del="${i}" aria-label="Delete picture card" title="Delete picture card">&times;</button>
                        </div>
                    </div>
                    <div class="dep-muted">${escapeHtml(c.looks || '')}</div>
                </div>`).join('') : '<div class="dep-muted">No Picture Cards yet.</div>';

            listEl.querySelectorAll('[data-pc-edit]').forEach(btn => {
                btn.addEventListener('click', () => {
                    editIdx = Number(btn.dataset.pcEdit);
                    const c = getPictureCards()[editIdx];
                    if (!c) return;
                    host.querySelector('#pcName').value = c.name || '';
                    host.querySelector('#pcKeys').value = (c.keys || []).join(', ');
                    host.querySelector('#pcLooks').value = c.looks || '';
                    host.querySelector('#pcNote').value = c.note || '';
                    host.querySelector('#pcNamed').checked = !!c.named;
                    formEl.hidden = false;
                });
            });
            listEl.querySelectorAll('[data-pc-del]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    if (savingPicCard) return;
                    savingPicCard = true;
                    btn.disabled = true;
                    try {
                        const idx = Number(btn.dataset.pcDel);
                        const next = getPictureCards().filter((_, i) => i !== idx);
                        const outcome = await savePictureCards(next);
                        if (outcome === 'reloaded') {
                            editIdx = -1;
                            formEl.hidden = true;
                            drawList();
                            return;
                        }
                        if (editIdx === idx) {
                            editIdx = -1;
                            formEl.hidden = true;
                        } else if (editIdx > idx) {
                            editIdx--;
                        }
                        drawList();
                        toast('Picture Card removed', 'ok');
                    } catch (err) {
                        toast(err?.message || 'Could not remove Picture Card', 'error');
                    } finally {
                        savingPicCard = false;
                        if (btn.isConnected) btn.disabled = false;
                    }
                });
            });
        }

        addBtn.addEventListener('click', () => {
            editIdx = -1;
            host.querySelector('#pcName').value = '';
            host.querySelector('#pcKeys').value = '';
            host.querySelector('#pcLooks').value = '';
            host.querySelector('#pcNote').value = '';
            host.querySelector('#pcNamed').checked = true;
            formEl.hidden = false;
        });
        host.querySelector('#pcCancel').addEventListener('click', () => { formEl.hidden = true; });
        const savePicBtn = host.querySelector('#pcSave');
        savePicBtn.addEventListener('click', async () => {
            if (savingPicCard || savePicBtn.disabled) return;
            const name = host.querySelector('#pcName').value.trim();
            const looks = host.querySelector('#pcLooks').value.trim();
            if (!name || !looks) { toast('Name and appearance are required.', 'info'); return; }
            const keys = host.querySelector('#pcKeys').value.split(',').map(k => k.trim()).filter(Boolean);
            const existing = editIdx >= 0 ? getPictureCards()[editIdx] : null;
            const entry = {
                id: existing?.id || crypto.randomUUID(),
                name,
                keys: keys.length ? keys : [name],
                looks,
                note: host.querySelector('#pcNote').value.trim(),
                named: host.querySelector('#pcNamed').checked,
                off: existing ? !!existing.off : false,
                scope: existing?.scope ? structuredClone(existing.scope) : { kind: 'all' },
            };
            const next = [...getPictureCards()];
            if (editIdx >= 0) next[editIdx] = entry;
            else next.push(entry);
            savingPicCard = true;
            savePicBtn.disabled = true;
            try {
                const outcome = await savePictureCards(next);
                editIdx = -1;
                formEl.hidden = true;
                drawList();
                if (outcome === 'saved') toast('Picture Card saved', 'ok');
            } catch (err) {
                toast(err?.message || 'Could not save Picture Card', 'error');
            } finally {
                savingPicCard = false;
                if (savePicBtn.isConnected) savePicBtn.disabled = false;
            }
        });
        drawList();
    }

    return {
        applicablePictureCards,
        renderSection,
    };
}
